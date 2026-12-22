/**
 * Shrinks a .glb in the admin app before it is saved/published (loaded on demand, not in the kids' path).
 *
 * Quality comes first; every step is either lossless or checked:
 * - Textures: resized only when bigger than MAX_TEXTURE px (phones cannot show more and run out of
 *   GPU memory), then re-encoded as WebP. Each result is decoded again and compared with the source
 *   pixels (PSNR); when it is not visually identical the next higher quality is tried, up to lossless
 *   WebP, and otherwise the original image is kept. Textures with transparency are never re-encoded
 *   (the browser canvas would darken the edges of cut-outs like hair or leaves).
 * - Normal / roughness / occlusion maps (data, not colours) get a stricter threshold than colour maps.
 * - Geometry + animations: duplicates removed, unused data pruned, redundant animation keyframes
 *   dropped (within 1e-6, see RESAMPLE_TOLERANCE), then Meshopt with high-precision quantisation (positions 16 bit,
 *   normals 14 bit, texture coordinates 14 bit), far below what can be seen on screen.
 * - Draw calls (lossless, the main cost of detailed models on phones): parts that share a material
 *   are merged into one mesh, and objects repeated many times (leaves, buttons…) are drawn as GPU
 *   instances. Animated, skinned and morphing parts are left untouched, so animations stay the same.
 *
 * - Optional (`simplify`), for models with more than SIMPLIFY_TARGET triangles (the book's scenes had up to 3.3
 *   million; a phone screen has fewer pixels than that): triangles are removed only where the surface
 *   moves by less than about a pixel in the AR view. The normals and texture coordinates count
 *   as well, so folds, faces and drawings keep their shape; vertices that a morph moves are all kept.
 *
 * The AR viewer already decodes WebP textures and Meshopt geometry, also offline.
 */
import { Box3, Matrix4, Quaternion, Vector3 } from 'three';
import { Document, Node, Primitive, Texture, WebIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTTextureWebP, type InstancedMesh } from '@gltf-transform/extensions';
import { compactPrimitive, dedup, dequantize, getTextureColorSpace, instance, join, listTextureSlots, meshopt, prune, resample, weld } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier, type SimplifierFlags } from 'meshoptimizer';

const MAX_TEXTURE = 2048;
// Minimum PSNR (dB) against the source pixels. ≥ 40 dB is visually indistinguishable for colour
// images; normal maps change shading, so they must match more closely.
const MIN_PSNR_COLOR = 40;
const MIN_PSNR_DATA = 44;
// Normal maps steer the lighting of every pixel: only (almost) exact copies are accepted
const MIN_PSNR_NORMAL = 50;
// Qualities tried in order; 1.0 is lossless WebP in Chromium (Android WebView)
const QUALITIES_COLOR = [0.9, 0.95, 1];
const QUALITIES_DATA = [0.95, 0.98, 1];
// Re-encoding must save at least this much, otherwise the original image is kept untouched
const MIN_SAVING = 0.85;
// Keyframes are dropped only where linear interpolation reproduces them within this tolerance. It is
// absolute (scene units), and the book's models use very small units: 1e-4 dropped up to 95 % of
// the keyframes and visibly changed poses (a head turned the other way); 1e-6 renders identically
// (~67 dB) and still removes 40-80 % of the animation data.
const RESAMPLE_TOLERANCE = 1e-6;
// Simplification: only above this many triangles, and no further than needed to come below it. The
// allowed error is relative to the size of each mesh and grows step by step: a scene is about 700 px
// wide in the AR view, so 0.001 of a character is well below a pixel and the last step (only reached by
// scenes with many separate figures, each a small part of the picture) about one.
const SIMPLIFY_TARGET = 250000;
const SIMPLIFY_ERRORS = [0.0005, 0.001, 0.0015, 0.0022, 0.003];
// Large rigid things (a building) show their edges and roof tiles: never beyond this
const SIMPLIFY_ERROR_LARGE = 0.0015;
// Things this many times smaller than the scene (a market stall in a town) cover few pixels: their error
// may be larger by that factor, up to the limit.
const SMALL_FROM = 5;
const SMALL_MAX = 30;
// Only the tiniest (flower pots) are also merged across texture seams (Meshopt's "Permissive"): on
// anything bigger (hair, tickets, the roof of a stall) that left visible specks.
const MERGE_SEAMS_FROM = 15;
// Small parts are cheap to draw: kept as they are
const SIMPLIFY_MIN_TRIANGLES = 1500;
// How much a change of the surface direction / the texture position counts next to a move of the surface
const NORMAL_WEIGHT = 0.15;
const UV_WEIGHT = 1;

export interface TextureReport {
  name: string;
  kind: 'color' | 'data';
  from: string; // e.g. "4096×4096 png 12.1 MB"
  to: string; // e.g. "2048×2048 webp 1.3 MB" or "unchanged"
  psnr?: number; // dB, Infinity = lossless
  reason?: string;
}

export interface CompressResult {
  data: ArrayBuffer;
  before: number;
  after: number;
  textures: TextureReport[];
  trianglesBefore: number;
  trianglesAfter: number;
}

/**
 * A detailed object used in several places (palm trees, market stalls): merging would write every copy into
 * the file and into the phone's memory, which costs more than the few draw calls it saves.
 */
function isRepeatedDetail(node: Node): boolean {
  const mesh = node.getMesh();
  if (!mesh || mesh.listParents().filter((p) => p instanceof Node).length < 2) return false;
  return mesh.listPrimitives().some((p) => (p.getIndices()?.getCount() ?? 0) / 3 > SIMPLIFY_MIN_TRIANGLES);
}

/** Every place where a node draws its mesh: one, or one per copy when the node repeats it (GPU instancing). */
function instancePlaces(node: Node): Matrix4[] {
  const world = new Matrix4().fromArray(node.getWorldMatrix());
  const copies = node.getExtension<InstancedMesh>('EXT_mesh_gpu_instancing');
  const count = copies?.listAttributes()[0]?.getCount() ?? 0;
  if (!copies || count === 0) return [world];
  const [t, r, s] = ['TRANSLATION', 'ROTATION', 'SCALE'].map((k) => copies.getAttribute(k));
  return Array.from({ length: count }, (_, i) =>
    new Matrix4()
      .compose(
        new Vector3().fromArray(t?.getElement(i, []) ?? [0, 0, 0]),
        new Quaternion().fromArray(r?.getElement(i, []) ?? [0, 0, 0, 1]),
        new Vector3().fromArray(s?.getElement(i, []) ?? [1, 1, 1])
      )
      .premultiply(world)
  );
}

/**
 * How many times larger the scene is than each rigid mesh, at the largest place it is used. Characters
 * move with their skeleton and some things grow in the animation: their size cannot be read from the
 * file like this, so they are not in the result (normal limit).
 */
function measureSmallness(doc: Document): Map<Primitive, number> {
  const root = doc.getRoot();
  const growing = new Set<Node>();
  root.listAnimations().forEach((a) =>
    a.listChannels().forEach((c) => {
      if (c.getTargetPath() === 'scale') c.getTargetNode()?.traverse((n) => growing.add(n));
    })
  );
  const sizes = new Map<Primitive, number>();
  const unknown = new Set<Primitive>();
  const all = new Box3();
  const extent = (b: Box3) => Math.max(...b.getSize(new Vector3()).toArray());
  for (const node of root.listNodes()) {
    const prims = node.getMesh()?.listPrimitives() ?? [];
    if (node.getSkin() || growing.has(node)) {
      prims.forEach((p) => unknown.add(p));
      continue;
    }
    const places = instancePlaces(node);
    for (const prim of prims) {
      const position = prim.getAttribute('POSITION');
      if (!position) continue;
      const box = new Box3(new Vector3().fromArray(position.getMin([])), new Vector3().fromArray(position.getMax([])));
      for (const place of places) {
        const placed = box.clone().applyMatrix4(place);
        all.union(placed);
        sizes.set(prim, Math.max(sizes.get(prim) ?? 0, extent(placed)));
      }
    }
  }
  const total = extent(all);
  const out = new Map<Primitive, number>();
  sizes.forEach((size, prim) => {
    if (size > 0 && !unknown.has(prim)) out.set(prim, Math.max(1, total / size));
  });
  return out;
}

/** Prepares a mesh; the result gives its triangles without those that make no visible difference (see SIMPLIFY_ERRORS). */
function simplifier(prim: Primitive, smallness: number | undefined): ((error: number) => Uint32Array) | null {
  const position = prim.getAttribute('POSITION');
  const indices = prim.getIndices();
  if (prim.getMode() !== 4 || !position || !indices) return null; // 4 = triangles
  if (indices.getCount() / 3 < SIMPLIFY_MIN_TRIANGLES) return null;
  const n = position.getCount();
  const points = new Float32Array(n * 3);
  const el: number[] = [];
  for (let i = 0; i < n; i++) {
    position.getElement(i, el);
    points.set([el[0], el[1], el[2]], i * 3);
  }
  // Normal (3) + first texture coordinate (2) of every vertex
  const normal = prim.getAttribute('NORMAL');
  const uv = prim.getAttribute('TEXCOORD_0');
  const extra = new Float32Array(n * 5);
  for (let i = 0; i < n; i++) {
    if (normal) extra.set(normal.getElement(i, el).slice(0, 3), i * 5);
    if (uv) extra.set(uv.getElement(i, el).slice(0, 2), i * 5 + 3);
  }
  // Parts that change shape (mouth, eyes) keep every vertex that moves
  const locked = new Uint8Array(n);
  for (const target of prim.listTargets()) {
    const move = target.getAttribute('POSITION');
    if (!move) continue;
    for (let i = 0; i < n; i++) if (move.getElement(i, el).some((v) => Math.abs(v) > 1e-9)) locked[i] = 1;
  }
  const weights = [NORMAL_WEIGHT, NORMAL_WEIGHT, NORMAL_WEIGHT, UV_WEIGHT, UV_WEIGHT];
  const all = new Uint32Array(indices.getArray()!);
  const small = smallness !== undefined && smallness >= SMALL_FROM;
  const flags: SimplifierFlags[] = small && smallness >= MERGE_SEAMS_FROM ? ['Permissive'] : [];
  // A character (no known size) or a small thing may go further than a large one
  const allowed = (error: number) =>
    small ? error * Math.min(SMALL_MAX, smallness) : smallness !== undefined ? Math.min(error, SIMPLIFY_ERROR_LARGE) : error;
  return (error) => MeshoptSimplifier.simplifyWithAttributes(all, points, 3, extra, 5, weights, locked, 0, allowed(error), flags)[0];
}

function countTriangles(doc: Document): number {
  let n = 0;
  for (const mesh of doc.getRoot().listMeshes())
    for (const prim of mesh.listPrimitives()) {
      if (prim.getMode() !== 4) continue; // TRIANGLES
      const idx = prim.getIndices();
      n += (idx ? idx.getCount() : prim.getAttribute('POSITION')?.getCount() ?? 0) / 3;
    }
  return Math.round(n);
}

const BITMAP_OPTS: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };

function mb(n: number): string {
  return `${(n / 1048576).toFixed(n < 1048576 ? 2 : 1)} MB`;
}

function pixels(source: CanvasImageSource, w: number, h: number): ImageData | null {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

function hasTransparency(img: ImageData): boolean {
  const d = img.data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return true;
  return false;
}

/** Peak signal-to-noise ratio of the RGB channels (Infinity when identical). */
export function psnr(a: ImageData, b: ImageData): number {
  const x = a.data;
  const y = b.data;
  let sum = 0;
  for (let i = 0; i < x.length; i += 4) {
    const r = x[i] - y[i];
    const g = x[i + 1] - y[i + 1];
    const bl = x[i + 2] - y[i + 2];
    sum += r * r + g * g + bl * bl;
  }
  if (sum === 0) return Infinity;
  const mse = sum / ((x.length / 4) * 3);
  return 10 * Math.log10((255 * 255) / mse);
}

function toBlob(img: ImageData, type: string, quality?: number): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  canvas.getContext('2d')!.putImageData(img, 0, 0);
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

async function compressTexture(tex: Texture, index: number): Promise<TextureReport> {
  const image = tex.getImage()!;
  const mime = tex.getMimeType();
  const ext = mime.replace('image/', '').replace('jpeg', 'jpg');
  const kind: 'color' | 'data' = getTextureColorSpace(tex) === 'srgb' ? 'color' : 'data';
  const report: TextureReport = { name: tex.getName() || tex.getURI() || `#${index + 1}`, kind, from: '', to: 'unchanged' };

  const bitmap = await createImageBitmap(new Blob([image as BlobPart], { type: mime }), BITMAP_OPTS);
  const { width, height } = bitmap;
  report.from = `${width}×${height} ${ext} ${mb(image.byteLength)}`;
  const scale = Math.min(1, MAX_TEXTURE / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const source = pixels(bitmap, w, h);
  bitmap.close();
  if (!source) return { ...report, reason: 'no canvas' };
  if (hasTransparency(source)) return { ...report, reason: 'transparent: kept as is' };

  const resized = scale < 1;
  const isNormal = listTextureSlots(tex).some((s) => /normal/i.test(s));
  const minPsnr = kind === 'color' ? MIN_PSNR_COLOR : isNormal ? MIN_PSNR_NORMAL : MIN_PSNR_DATA;
  for (const q of kind === 'color' ? QUALITIES_COLOR : QUALITIES_DATA) {
    const blob = await toBlob(source, 'image/webp', q);
    if (!blob || blob.type !== 'image/webp') return { ...report, reason: 'no WebP encoder' };
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // Only worth it when clearly smaller (or when the image had to be resized anyway)
    if (!resized && bytes.byteLength > image.byteLength * MIN_SAVING) continue;
    const check = await createImageBitmap(blob, BITMAP_OPTS);
    const decoded = pixels(check, w, h);
    check.close();
    if (!decoded) continue;
    const score = psnr(source, decoded);
    if (score < minPsnr) continue;
    tex.setImage(bytes).setMimeType('image/webp');
    if (tex.getURI()) tex.setURI(tex.getURI().replace(/\.(png|jpe?g|webp)$/i, '.webp'));
    return { ...report, to: `${w}×${h} webp ${mb(bytes.byteLength)}`, psnr: score };
  }

  if (resized) {
    // Too big for phones but WebP could not keep the quality: store the resized image losslessly
    const png = await toBlob(source, 'image/png');
    if (png) {
      tex.setImage(new Uint8Array(await png.arrayBuffer())).setMimeType('image/png');
      if (tex.getURI()) tex.setURI(tex.getURI().replace(/\.(jpe?g|webp)$/i, '.png'));
      return { ...report, to: `${w}×${h} png ${mb(png.size)}`, psnr: Infinity };
    }
  }
  return { ...report, reason: 'no smaller version with the same quality' };
}

async function compressTextures(doc: Document, onStep?: (msg: string) => void): Promise<TextureReport[]> {
  const textures = doc.getRoot().listTextures();
  const reports: TextureReport[] = [];
  for (let i = 0; i < textures.length; i++) {
    const tex = textures[i];
    const mime = tex.getMimeType();
    if (!tex.getImage() || (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp')) continue;
    onStep?.(`Mengompres tekstur ${i + 1}/${textures.length}…`);
    try {
      reports.push(await compressTexture(tex, i));
    } catch (err) {
      console.warn('Texture kept as is:', err);
    }
  }
  const usesWebp = textures.some((t) => t.getMimeType() === 'image/webp');
  if (usesWebp) doc.createExtension(EXTTextureWebP).setRequired(true);
  return reports;
}

const DRACO = 'KHR_draco_mesh_compression';

/** Models exported with Draco geometry: read with the decoder the AR view already ships with. */
function usesDraco(input: ArrayBuffer): boolean {
  const jsonLength = new DataView(input).getUint32(12, true);
  return new TextDecoder().decode(new Uint8Array(input, 20, jsonLength)).includes(DRACO);
}

type DracoFactory = (options: { wasmBinary: ArrayBuffer }) => Promise<unknown>;

async function dracoDecoder(): Promise<unknown> {
  const w = window as unknown as { DracoDecoderModule?: DracoFactory };
  const base = new URL('./draco/', window.location.href).href;
  if (!w.DracoDecoderModule)
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = `${base}draco_wasm_wrapper.js`;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('Draco decoder not available'));
      document.head.appendChild(script);
    });
  const wasmBinary = await (await fetch(`${base}draco_decoder.wasm`)).arrayBuffer();
  return w.DracoDecoderModule!({ wasmBinary });
}

/** Compresses a .glb. Returns the original data when compression would not make it smaller. */
export async function compressGlb(
  input: ArrayBuffer,
  onStep?: (msg: string) => void,
  options: { simplify?: boolean } = {}
): Promise<CompressResult> {
  await MeshoptEncoder.ready;
  await MeshoptDecoder.ready;
  await MeshoptSimplifier.ready;
  const io = new WebIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder });

  if (usesDraco(input)) io.registerDependencies({ 'draco3d.decoder': await dracoDecoder() });

  onStep?.('Membaca model…');
  const doc = await io.readBinary(new Uint8Array(input));
  // Read, but written with Meshopt instead
  doc.getRoot().listExtensionsUsed().filter((e) => e.extensionName === DRACO).forEach((e) => e.dispose());
  const textures = await compressTextures(doc, onStep);
  onStep?.('Merapikan geometri & animasi…');
  await doc.transform(dedup(), instance({ min: 5 }), join({ keepNamed: false, filter: (node) => !isRepeatedDetail(node) }), prune(), resample({ tolerance: RESAMPLE_TOLERANCE }));
  const trianglesBefore = countTriangles(doc);
  if (options.simplify && trianglesBefore > SIMPLIFY_TARGET) {
    onStep?.('Menyederhanakan bentuk…');
    await doc.transform(dequantize(), weld());
    // A mesh can be used in several places: simplified once
    const prims = new Set(doc.getRoot().listMeshes().flatMap((m) => m.listPrimitives()));
    const smallness = measureSmallness(doc);
    const work = [...prims].map((prim) => ({ prim, run: simplifier(prim, smallness.get(prim)), kept: null as Uint32Array | null })).filter((w) => w.run);
    const others = trianglesBefore - work.reduce((sum, w) => sum + w.prim.getIndices()!.getCount() / 3, 0);
    for (const error of SIMPLIFY_ERRORS) {
      let total = others;
      for (const w of work) {
        w.kept = w.run!(error);
        total += w.kept.length / 3;
      }
      if (total <= SIMPLIFY_TARGET) break;
    }
    for (const { prim, kept } of work) {
      const indices = prim.getIndices()!;
      if (!kept?.length || kept.length >= indices.getCount()) continue;
      const n = prim.getAttribute('POSITION')!.getCount();
      prim.setIndices(indices.clone().setArray(n > 65534 ? new Uint32Array(kept) : new Uint16Array(kept)));
      compactPrimitive(prim);
    }
    await doc.transform(prune());
  }
  const trianglesAfter = countTriangles(doc);
  onStep?.('Mengompres geometri…');
  await doc.transform(
    meshopt({
      encoder: MeshoptEncoder,
      level: 'medium',
      quantizePosition: 16,
      quantizeNormal: 14,
      quantizeTexcoord: 14,
      quantizeColor: 10,
      quantizeWeight: 10,
      quantizeGeneric: 14,
    })
  );
  onStep?.('Menyimpan…');
  const out = await io.writeBinary(doc);

  // Far fewer triangles are worth a file that is not smaller (e.g. it was packed with Draco before)
  if (out.byteLength >= input.byteLength && trianglesAfter > trianglesBefore * 0.7) {
    return { data: input, before: input.byteLength, after: input.byteLength, textures, trianglesBefore, trianglesAfter: trianglesBefore };
  }
  return { data: out.slice().buffer as ArrayBuffer, before: input.byteLength, after: out.byteLength, textures, trianglesBefore, trianglesAfter };
}
