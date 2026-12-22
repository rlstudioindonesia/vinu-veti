import React, { useEffect, useRef, useState, useCallback } from 'react';
import * as THREE from 'three';
import { ARQRTarget } from '../../types/arBook';
import { barcodeScanner, QRAnchor } from '../../services/barcodeScanner';
import { getModelEntries } from '../../services/db';
import { downloadProgress, prefetchSticker, resolveModelForAR } from '../../services/contentPack';
import { forgetModel, isModelCached, loadGlbCached, modelCacheRoom, normalizeModel } from '../../utils/modelLoader';
import { qrTracker } from '../../services/qrTracker';
import { focalFromVideo, Point2, qrPoseFromCorners } from '../../utils/qrPose';
import { GravityTracker, GyroTracker, QrPoseStabilizer, uprightPose } from '../../utils/poseFilter';
import { Hand, AlertTriangle, RotateCw, RotateCcw } from 'lucide-react';
import { useI18n } from '../../i18n';
import { isLowEndDevice, isMemoryConstrained } from '../../utils/platform';

interface ThreeCanvasProps {
  target: ARQRTarget | null;
  /** Stickers of the next (and previous) pages: prepared in the background so they appear instantly. */
  upcoming?: ARQRTarget[];
  qrAnchor: QRAnchor | null;
  /**
   * Called once each time the character appears on screen (new sticker, or back after losing the QR),
   * with the animation shown (0 = main model, 1… = extra animations).
   */
  onModelShown?: (variant: number) => void;
  /**
   * The child touched the character; `variant` is the animation now shown and `changed` whether that
   * is another animation than before (its own voice). Returning true means the touch did something
   * (a voice), so the character answers with its little jump even when it has a single animation.
   */
  onCharacterTap?: (variant: number, changed: boolean) => boolean | void;
}

/** One uploaded .glb of the sticker's character (main model or an extra animation file). */
interface Variant {
  pivot: THREE.Group;
  mixer: THREE.AnimationMixer | null;
  actions: THREE.AnimationAction[];
}

/** One step of the tap cycle: a variant and one of its animation clips (-1 = no animation). */
interface Step {
  variant: number;
  clip: number;
}

// Taps this close to the character (screen px) also count, so small fingers do not miss it
const TAP_PADDING_PX = 36;
// Finger travel (screen px) before a sideways swipe starts turning the character
const TURN_START_PX = 16;
// Turn per swipe distance (radians per screen px): a swipe across the screen ≈ one full turn
const TURN_PER_PX = 0.016;
// After a flick the character keeps turning and slows down with this time constant (s)
const SPIN_DECAY_S = 0.5;
// Zoom range (pinch / mouse wheel), relative to the sticker's own size
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 6;
// The shown turn and size ease towards the finger's (s): smooth, but still directly under the finger
const VIEW_EASE_S = 0.05;
// Little "jump" when the character is touched
const BOUNCE_MS = 280;
// Loading a character never spins forever: shader compilation (it can hang when the GPU runs out of
// memory) is given this long, and opening + preparing the model (download time not counted) this long
const COMPILE_TIMEOUT_MS = 5000;
const LOAD_TIMEOUT_MS = 90000;

function withTimeout<T>(job: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return Promise.race([job, new Promise<'timeout'>((r) => window.setTimeout(() => r('timeout'), ms))]);
}
// Appear (springy pop) / disappear (shrink) animation durations
const APPEAR_S = 0.42;
const DISAPPEAR_S = 0.24;

/** Ease-out with a small overshoot: grows a bit past full size, then settles (a friendly "pop"). */
function easeOutBack(x: number): number {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
}

function smoothstep(x: number): number {
  return x * x * (3 - 2 * x);
}

/** Frees GPU memory of a model that is no longer shown (important for big .glb files). */
function disposeObject(obj: THREE.Object3D) {
  obj.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const m of mats) {
      for (const v of Object.values(m)) if (v instanceof THREE.Texture) v.dispose();
      m.dispose();
    }
  });
}

interface Outgoing {
  group: THREE.Group;
  base: THREE.Matrix4;
  start: number;
  mixer: THREE.AnimationMixer | null;
}

// Render resolution adapts to how fast the phone draws the current character: detailed models
// lower it a little (sharpness barely changes on a phone screen) instead of stuttering.
const LOW_END = isLowEndDevice();
// iPhone/iPad: a 3× screen at ratio 2 makes a canvas Safari's memory limit does not leave room for
const MEMORY_TIGHT = isMemoryConstrained();
const MAX_PIXEL_RATIO = Math.min(window.devicePixelRatio || 1, MEMORY_TIGHT ? 1.5 : 2);
const MIN_PIXEL_RATIO = Math.min(MAX_PIXEL_RATIO, LOW_END ? 0.75 : 1);
const SLOW_FRAME_S = 1 / 40;
const FAST_FRAME_S = 1 / 55;
// The picture is drawn once per camera frame (phone cameras give ~30 fps; the screen refreshes at 60
// or more): the character changes in step with the video, and the GPU does half the work (less heat
// and battery during long reading sessions). While the phone turns faster than this per screen
// refresh (radians, ~14°/s) every refresh is drawn, so the gyroscope keeps the model glued on.
const FAST_TURN_RAD = 0.004;
// No camera frame for this long (ms): draw every refresh as before
const CAMERA_FRAME_STALE_MS = 150;

// Model height in QR-sticker widths when modelScale = 1
const BASE_MODEL_HEIGHT = 2.0;
/** Video pixels → screen (CSS) pixels, taking the object-cover crop of the video into account. */
function videoToScreen(anchor: QRAnchor, cw: number, ch: number) {
  const scale = Math.max(cw / anchor.videoWidth, ch / anchor.videoHeight);
  const offX = (cw - anchor.videoWidth * scale) / 2;
  const offY = (ch - anchor.videoHeight * scale) / 2;
  return { scale, map: (p: Point2): Point2 => ({ x: offX + p.x * scale, y: offY + p.y * scale }) };
}

/** Memory-cache key of a sticker's model file: changes with every new version. */
function modelKey(target: ARQRTarget, index: number): string {
  const entry = getModelEntries(target)[index];
  return `${entry.id}|${target.updatedAt ?? ''}|${entry.url ?? ''}`;
}

// Wait after the current character appeared before preparing the next pages (it must settle first)
const PREFETCH_DELAY_MS = 1500;
// Keep this much of the model memory budget free when preparing models ahead of time
const PREFETCH_RESERVE = 24 * 1048576;

function normalizeCode(code: string) {
  return (code || '').trim().toLowerCase();
}

/** Fallback when no corners are known: corners of the axis-aligned box (QR assumed facing the camera). */
function boxCorners(a: QRAnchor): Point2[] {
  return [
    { x: a.x, y: a.y },
    { x: a.x + a.width, y: a.y },
    { x: a.x + a.width, y: a.y + a.height },
    { x: a.x, y: a.y + a.height },
  ];
}

/** Area of a quadrilateral (shoelace formula). */
function quadArea(p: Point2[]): number {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const j = (i + 1) % p.length;
    a += p[i].x * p[j].y - p[j].x * p[i].y;
  }
  return Math.abs(a) / 2;
}

// Model space → QR space: the model's up (+Y) becomes the QR normal (+Z, out of the paper) and the
// model's front (+Z) faces the QR's bottom edge, i.e. the reader holding the book.
const STAND_ON_QR = new THREE.Matrix4().makeRotationX(Math.PI / 2);

// Scratch objects reused by the render loop: no new allocations every frame (on budget phones the
// garbage collector otherwise causes small, regular stutters)
const _m1 = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();

// The turn / zoom hint is shown the first few times a character appears
function gestureHintsLeft(): number {
  try {
    const n = Number(localStorage.getItem('vv_gesture_hint') || 0);
    if (n >= 3) return 0;
    localStorage.setItem('vv_gesture_hint', String(n + 1));
    return 3 - n;
  } catch {
    return 0;
  }
}

export const ThreeCanvas: React.FC<ThreeCanvasProps> = ({ target, upcoming, qrAnchor, onModelShown, onCharacterTap }) => {
  const { t: tr, lang } = useI18n();
  const onShownRef = useRef(onModelShown);
  onShownRef.current = onModelShown;
  const onTapRef = useRef(onCharacterTap);
  onTapRef.current = onCharacterTap;
  const announcedRef = useRef<boolean>(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const warmupRef = useRef<Array<{ pivot: THREE.Object3D; done: () => void }>>([]);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  // Anchor on the QR (pose set every frame); holds every animation variant of the character
  const modelRef = useRef<THREE.Group | null>(null);
  const variantsRef = useRef<Array<Variant | null>>([]);
  const stepsRef = useRef<Step[]>([]);
  const stepIndexRef = useRef<number>(0);
  const activeVariantRef = useRef<number>(-1);
  const bounceStartRef = useRef<number>(0);
  // Appear/disappear animation: 0 = hidden, 1 = fully shown
  const presenceRef = useRef<number>(0);
  const risingRef = useRef<boolean>(true);
  const baseMatrixRef = useRef<THREE.Matrix4 | null>(null);
  const outgoingRef = useRef<Outgoing[]>([]);

  // Latest props for the render loop (avoids stale closures)
  const anchorRef = useRef<QRAnchor | null>(qrAnchor);
  anchorRef.current = qrAnchor;
  const targetRef = useRef<ARQRTarget | null>(target);
  targetRef.current = target;

  // Jitter filtering of the tracked QR + real-world "up" from the accelerometer
  const stabilizerRef = useRef(new QrPoseStabilizer());
  const lastAnchorRef = useRef<QRAnchor | null>(null);
  const lastTrackSeqRef = useRef(0);
  // Previous QR reading (centre direction + capture time), to calibrate the gyroscope
  const lastReadingRef = useRef<{ dir: THREE.Vector3; t: number } | null>(null);
  // Diagnostics overlay (tap the sticker name 5x in the AR view)
  const statsRef = useRef<{ reads: number[]; latency: number }>({ reads: [], latency: 0 });
  const [debugText, setDebugText] = useState<string | null>(null);
  const gyroRef = useRef<GyroTracker | null>(null);
  // Pictures drawn per second (diagnostics: follows the camera frame rate)
  const drawFpsRef = useRef(0);

  // Touch interaction: turn (swipe / two-finger twist, any number of full turns) and zoom (pinch).
  // yaw/userScale follow the fingers; the shown values ease towards them every frame.
  const yawRef = useRef<number>(0);
  const userScaleRef = useRef<number>(1);
  const viewRef = useRef({ yaw: 0, scale: 1, spin: 0 }); // shown turn, shown size, flick speed (rad/s)
  const pointerRef = useRef<{ down: boolean; x: number; y: number; t: number; startX: number; startY: number; turning: boolean }>({
    down: false, x: 0, y: 0, t: 0, startX: 0, startY: 0, turning: false,
  });
  const pinchRef = useRef<{ dist: number; angle: number; base: number } | null>(null);
  // Turned or zoomed away from the start: the reset button is shown
  const [viewChanged, setViewChanged] = useState(false);
  const [showGestureHint, setShowGestureHint] = useState(false);

  const [loadingModel, setLoadingModel] = useState<boolean>(false);
  // What the loading is doing now (shown, so a screenshot tells where a slow phone is stuck)
  const [loadStage, setLoadStage] = useState<'open' | 'gpu'>('open');
  const [loadPercent, setLoadPercent] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Bumped to load the sticker again after a failed download (internet back, or a tap on the message)
  const [retry, setRetry] = useState(0);
  const [showHint, setShowHint] = useState<boolean>(false);
  // The browser cannot draw 3D at all (graphics acceleration off, very old phone)
  const [noWebgl, setNoWebgl] = useState(false);

  // Scene setup + render loop
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const scene = new THREE.Scene();
    sceneRef.current = scene;
    const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 500);
    cameraRef.current = camera;

    // Budget phones skip multisampling: costly there, and hardly visible at their pixel density
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ alpha: true, antialias: !LOW_END, powerPreference: 'default' });
    } catch (err) {
      // Without this the whole app stopped; the camera and QR reading keep working
      console.warn('AR: WebGL not available', err);
      setNoWebgl(true);
      return;
    }
    let pixelRatio = MAX_PIXEL_RATIO;
    renderer.setPixelRatio(pixelRatio);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    renderer.setClearColor(0x000000, 0);
    // The GPU ran out of memory (model too heavy for this phone): say so instead of an endless
    // "loading" or an empty picture. When the browser restores the GPU the character is loaded again
    // once; if it happens again, a tap on the message tries again (no endless lose-reload loop).
    let gpuLosses = 0;
    renderer.domElement.addEventListener(
      'webglcontextlost',
      (e) => {
        e.preventDefault();
        gpuLosses++;
        setLoadingModel(false);
        setLoadError('heavy');
      },
      false
    );
    renderer.domElement.addEventListener('webglcontextrestored', () => gpuLosses <= 1 && setRetry((r) => r + 1), false);
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const root = new THREE.Group();
    root.matrixAutoUpdate = false;
    root.visible = false;
    scene.add(root);
    modelRef.current = root;

    scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 1.6));
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.8);
    keyLight.position.set(1.5, 3, 2.5);
    scene.add(keyLight);

    const resize = () => {
      const w = container.clientWidth || window.innerWidth;
      const h = container.clientHeight || window.innerHeight;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    resize();
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(container);

    const gravity = new GravityTracker();
    gravity.start();
    const gyro = new GyroTracker();
    gyro.start();
    // The optical tracker uses the phone's rotation to predict where the QR moves between frames
    qrTracker.rotationSince = (t) => (gyro.active ? gyro.rotationSince(t) : null);
    gyroRef.current = gyro;

    const clock = new THREE.Clock();
    let frameId = 0;
    // Nothing on screen: the canvas is cleared once and then left alone (more CPU/GPU for the camera
    // and QR tracking, less battery)
    let drewLastFrame = true;
    // Average frame time while a character is shown, checked once per second for the resolution
    let frameAvg = 1 / 60;
    let frameCheck = 0;
    let fastFor = 0;
    // Animation time not drawn yet (refreshes skipped between camera frames), and drawing statistics
    let mixerTime = 0;
    let outgoingTime = 0;
    let lastCameraFrame = -1;
    const draws: number[] = [];
    const animate = () => {
      frameId = requestAnimationFrame(animate);
      const rawDelta = clock.getDelta();
      const delta = Math.min(rawDelta, 0.05);
      const active = variantsRef.current[activeVariantRef.current];
      if (modelRef.current?.visible) mixerTime += delta;
      let turnAngle = 0;

      const model = modelRef.current;
      const anchor = anchorRef.current;
      const t = targetRef.current;
      if (model) {
        let want = false;
        if (!anchor || !t) {
          announcedRef.current = false;
          stabilizerRef.current.reset();
          lastAnchorRef.current = null;
          lastReadingRef.current = null;
          gyro.poll();
          gyro.take(); // drop rotation accumulated while nothing was tracked
        } else {
          const cw = container.clientWidth || window.innerWidth;
          const ch = container.clientHeight || window.innerHeight;
          const { scale: coverScale, map } = videoToScreen(anchor, cw, ch);

          // Match the 3D camera to the phone camera so 3D and video line up
          const focal = focalFromVideo(anchor.videoWidth, anchor.videoHeight) * coverScale;
          const fov = THREE.MathUtils.radToDeg(2 * Math.atan(ch / 2 / focal));
          if (Math.abs(camera.fov - fov) > 0.01) {
            camera.fov = fov;
            camera.updateProjectionMatrix();
          }

          // Follow the phone's own rotation (gyroscope) every frame, then correct with new QR readings
          const stab = stabilizerRef.current;
          const now = performance.now();
          gyro.poll();
          const turn = gyro.take();
          if (turn) turnAngle = 2 * Math.acos(Math.min(1, Math.abs(turn.w)));
          stab.applyCameraRotation(turn);
          gravity.applyCameraRotation(turn);
          // Measurement for this frame: the frame-by-frame tracker when it follows this sticker
          // (every camera frame, steady), otherwise a new decode result
          let reading: QRAnchor | null = null;
          let precise = false;
          const tracked = qrTracker.latest;
          const tracking = qrTracker.isTracking() && tracked && normalizeCode(tracked.text) === normalizeCode(t.qrCode);
          if (tracking && tracked.seq !== lastTrackSeqRef.current) {
            lastTrackSeqRef.current = tracked.seq;
            reading = tracked.anchor;
            precise = true;
          }
          if (lastAnchorRef.current !== anchor) {
            lastAnchorRef.current = anchor;
            if (!tracking) reading = anchor;
          }
          if (reading) {
            const anchor = reading;
            const raw = (anchor.cornerPoints?.length === 4 ? anchor.cornerPoints : boxCorners(anchor)).map(map);
            const measured = qrPoseFromCorners(raw, focal, cw / 2, ch / 2);
            if (measured) {
              // The reading describes the frame captured a moment ago (scan latency)
              const capturedAt = anchor.timestamp ? now - (Date.now() - anchor.timestamp) : now;
              const st = statsRef.current;
              st.reads.push(now);
              st.latency = st.latency * 0.8 + (now - capturedAt) * 0.2;
              const dir = new THREE.Vector3().setFromMatrixPosition(measured).normalize();
              const prev = lastReadingRef.current;
              if (prev && capturedAt - prev.t < 400) gyro.calibrate(prev.dir, prev.t, dir, capturedAt);
              lastReadingRef.current = { dir, t: capturedAt };
              // Bring it forward to "now" with the phone's rotation since that frame, so the model does
              // not trail behind the QR while the phone is shaken
              const since = gyro.rotationSince(capturedAt);
              if (since) measured.premultiply(new THREE.Matrix4().makeRotationFromQuaternion(since.invert()));
              stab.addMeasurement(measured, now, quadArea(raw) / (focal * focal), precise, capturedAt);
            }
          }
          // QR briefly not detected (motion blur): with a gyroscope the model stays put on the sticker;
          // without one, hide it soon so it does not float in the wrong place
          const lostFor = stab.msSinceMeasurement(now);
          const smoothed = lostFor < (gyro.active ? 1500 : 600) ? stab.pose(delta) : null;
          const pose = smoothed ? uprightPose(smoothed, gravity.get()) : null;
          if (pose) {
            // Touch feedback: a quick squash-and-stretch jump
            const b = (now - bounceStartRef.current) / BOUNCE_MS;
            const bounce = b >= 0 && b < 1 ? 1 + 0.12 * Math.sin(b * Math.PI) : 1;
            // Turn and zoom from the fingers, eased; a flick keeps spinning for a moment
            const view = viewRef.current;
            if (!pointerRef.current.down && !pinchRef.current && Math.abs(view.spin) > 0.01) {
              yawRef.current += view.spin * delta;
              view.spin *= Math.exp(-delta / SPIN_DECAY_S);
            }
            const ease = 1 - Math.exp(-delta / VIEW_EASE_S);
            view.yaw += (yawRef.current - view.yaw) * ease;
            view.scale *= Math.pow(userScaleRef.current / view.scale, ease);
            const size = BASE_MODEL_HEIGHT * (t.modelScale || 1) * view.scale * bounce;
            baseMatrixRef.current = (baseMatrixRef.current ?? new THREE.Matrix4())
              .copy(pose)
              .multiply(STAND_ON_QR)
              .multiply(_m1.makeTranslation(0, t.elevationOffset || 0, 0))
              .multiply(_m1.makeRotationY(view.yaw))
              .multiply(_m1.makeScale(size, size, size));
            want = model.children.some((c) => c.visible);
            if (want && !announcedRef.current) {
              announcedRef.current = true;
              onShownRef.current?.(Math.max(0, activeVariantRef.current));
            }
          }
        }

        // Pop in when the character appears, shrink away when the QR is gone (scaled at its feet)
        const p = presenceRef.current;
        if (want && !risingRef.current) risingRef.current = true;
        if (!want && risingRef.current) risingRef.current = false;
        presenceRef.current = want ? Math.min(1, p + delta / APPEAR_S) : Math.max(0, p - delta / DISAPPEAR_S);
        const pr = presenceRef.current;
        const s = risingRef.current ? easeOutBack(pr) : smoothstep(pr);
        if (baseMatrixRef.current && pr > 0.001) {
          model.matrixAutoUpdate = false;
          model.matrix.copy(baseMatrixRef.current).multiply(_m1.makeScale(s, s, s));
          model.visible = true;
        } else {
          model.visible = false;
        }
      }

      // Exposed for automated tests / diagnostics (appear-disappear progress)
      let at: [number, number] | null = null;
      let rq: number[] | null = null;
      if (model?.visible) {
        model.matrix.decompose(_v1, _q1, _v2);
        rq = _q1.toArray();
        const p0 = _v1.setFromMatrixPosition(model.matrix).project(camera);
        at = [((p0.x + 1) / 2) * (container.clientWidth || window.innerWidth), ((1 - p0.y) / 2) * (container.clientHeight || window.innerHeight)];
      }
      (window as unknown as { __vvAR?: object }).__vvAR = { yaw: viewRef.current.yaw, zoom: viewRef.current.scale, presence: presenceRef.current, outgoing: outgoingRef.current.length, at, rq, dist: stabilizerRef.current.distance(), draw: drawFpsRef.current, track: `${qrTracker.mode} ${qrTracker.fps}fps ${qrTracker.ms.toFixed(1)}ms` };

      // Character of the previous QR shrinking away while the new one appears
      const now2 = performance.now();
      outgoingRef.current = outgoingRef.current.filter((o) => {
        const k = (now2 - o.start) / (DISAPPEAR_S * 1000);
        if (k >= 1) {
          scene.remove(o.group);
          o.mixer?.stopAllAction();
          disposeObject(o.group);
          return false;
        }
        const sc = 1 - smoothstep(k);
        o.group.matrix.copy(o.base).multiply(_m2.makeScale(sc, sc, sc));
        return true;
      });

      // GPU warm-up of newly loaded models (see prepareForGpu), in the same frame as the real render
      if (warmupRef.current.length > 0) {
        const holder = new THREE.Group();
        holder.matrixAutoUpdate = false;
        holder.matrix.makeTranslation(0, -0.5, -3).premultiply(camera.matrixWorld);
        const jobs = warmupRef.current.splice(0);
        jobs.forEach((j) => {
          j.pivot.visible = true;
          holder.add(j.pivot);
        });
        scene.add(holder);
        const w = container.clientWidth || window.innerWidth;
        const h = container.clientHeight || window.innerHeight;
        renderer.setScissorTest(true);
        renderer.setScissor(Math.floor(w / 2), Math.floor(h / 2), 1, 1);
        renderer.render(scene, camera);
        renderer.setScissorTest(false);
        scene.remove(holder);
        jobs.forEach((j) => {
          holder.remove(j.pivot);
          j.pivot.visible = false;
          j.done();
        });
      }

      if (outgoingRef.current.length > 0) outgoingTime += delta;
      const needsDraw = !!model?.visible || outgoingRef.current.length > 0;
      if (!needsDraw && !drewLastFrame) return;
      // Screen refresh pace, measured on every refresh (also the skipped ones: a slow GPU shows up as a
      // late refresh right after a drawn picture)
      if (model?.visible && rawDelta < 0.25) {
        frameAvg = frameAvg * 0.9 + rawDelta * 0.1;
        frameCheck += rawDelta;
        fastFor = frameAvg < FAST_FRAME_S ? fastFor + rawDelta : 0;
        if (frameCheck >= 1) {
          frameCheck = 0;
          let next = pixelRatio;
          if (frameAvg > SLOW_FRAME_S) next = Math.max(MIN_PIXEL_RATIO, pixelRatio - 0.25);
          else if (fastFor > 3) next = Math.min(MAX_PIXEL_RATIO, pixelRatio + 0.25);
          if (next !== pixelRatio) {
            pixelRatio = next;
            fastFor = 0;
            renderer.setPixelRatio(pixelRatio);
          }
        }
      }
      // Between camera frames there is nothing new to show (unless the phone turns fast)
      const cam = barcodeScanner.cameraFrame;
      const followCamera = cam.supported && performance.now() - cam.at < CAMERA_FRAME_STALE_MS;
      if (needsDraw && followCamera && cam.seq === lastCameraFrame && turnAngle < FAST_TURN_RAD) return;
      lastCameraFrame = cam.seq;
      drewLastFrame = needsDraw;

      if (model?.visible) active?.mixer?.update(Math.min(mixerTime, 0.1));
      mixerTime = 0;
      outgoingRef.current.forEach((o) => o.mixer?.update(Math.min(outgoingTime, 0.1)));
      outgoingTime = 0;
      renderer.render(scene, camera);
      const drawnAt = performance.now();
      draws.push(drawnAt);
      while (draws.length > 0 && drawnAt - draws[0] > 1000) draws.shift();
      drawFpsRef.current = draws.length;
    };
    animate();

    return () => {
      gravity.stop();
      gyro.stop();
      qrTracker.rotationSince = null;
      cancelAnimationFrame(frameId);
      warmupRef.current.splice(0).forEach((j) => j.done());
      resizeObserver.disconnect();
      renderer.dispose();
      if (container.contains(renderer.domElement)) container.removeChild(renderer.domElement);
      sceneRef.current = null;
      rendererRef.current = null;
    };
  }, []);

  /** Show one step of the cycle: its variant becomes visible and its clip plays from the start. */
  const activateStep = useCallback((index: number) => {
    const step = stepsRef.current[index];
    if (!step) return;
    stepIndexRef.current = index;
    variantsRef.current.forEach((v, i) => {
      if (!v) return;
      v.pivot.visible = i === step.variant;
      if (i !== step.variant) v.mixer?.stopAllAction();
    });
    const v = variantsRef.current[step.variant];
    activeVariantRef.current = step.variant;
    if (v && step.clip >= 0) {
      v.actions.forEach((a, i) => i !== step.clip && a.stop());
      v.actions[step.clip].reset().setLoop(THREE.LoopRepeat, Infinity).play();
    }
  }, []);

  const prepareForGpu = useCallback(async (pivot: THREE.Object3D) => {
    const renderer = rendererRef.current;
    const camera = cameraRef.current;
    const scene = sceneRef.current;
    if (!renderer || !camera || !scene) return;
    pivot.visible = true;
    try {
      // Waits for every shader of the model; on some phones this never finishes when the GPU is out of
      // memory, so after a while the model is shown anyway (shaders then finish on first draw)
      await withTimeout(renderer.compileAsync(pivot, camera, scene), COMPILE_TIMEOUT_MS);
      pivot.traverse((o) => {
        const mesh = o as THREE.Mesh;
        const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
        for (const m of mats) for (const v of Object.values(m)) if (v instanceof THREE.Texture) renderer.initTexture(v);
      });
      // Many phone GPU drivers only finish shaders/textures on the first real draw: the render loop
      // draws the model once into a single, invisible pixel so that cost is paid before it appears
      await withTimeout(new Promise<void>((done) => warmupRef.current.push({ pivot, done })), COMPILE_TIMEOUT_MS);
    } catch (err) {
      console.warn('GPU warm-up skipped:', err);
    }
    pivot.visible = false;
  }, []);

  // Load every .glb of the sticker once (main first, extra animations in the background), so
  // switching animations on touch is instant
  useEffect(() => {
    const root = modelRef.current;
    if (!root) return;

    const scene = sceneRef.current;
    if (scene && root.visible && root.children.length > 0) {
      // Previous sticker's character: shrink it away smoothly instead of cutting it off
      const group = new THREE.Group();
      group.matrixAutoUpdate = false;
      [...root.children].forEach((c) => group.add(c));
      const active = variantsRef.current[activeVariantRef.current];
      outgoingRef.current.push({ group, base: root.matrix.clone(), start: performance.now(), mixer: active?.mixer ?? null });
      scene.add(group);
      variantsRef.current.forEach((v) => v && v !== active && v.mixer?.stopAllAction());
    } else {
      variantsRef.current.forEach((v) => {
        v?.mixer?.stopAllAction();
        if (v) disposeObject(v.pivot);
      });
      root.clear();
    }
    root.visible = false;
    presenceRef.current = 0;
    baseMatrixRef.current = null;
    variantsRef.current = [];
    stepsRef.current = [];
    stepIndexRef.current = 0;
    activeVariantRef.current = -1;
    setLoadError(null);
    setShowHint(false);
    announcedRef.current = false;
    if (!target) return;

    let cancelled = false;
    setLoadingModel(true);
    setLoadStage('open');
    // Watchdog: opening/preparing the main model may not take forever (time spent downloading, which
    // shows its own percentage, does not count)
    let mainDone = false;
    let lastProgress = performance.now();
    const watchdog = window.setInterval(() => {
      if (mainDone || cancelled) return window.clearInterval(watchdog);
      if (downloadProgress(target.customGlbUrl) !== null) lastProgress = performance.now();
      else if (performance.now() - lastProgress > LOAD_TIMEOUT_MS) {
        window.clearInterval(watchdog);
        setLoadingModel(false);
        setLoadError('heavy');
      }
    }, 1000);
    yawRef.current = 0;
    userScaleRef.current = 1;
    viewRef.current = { yaw: 0, scale: 1, spin: 0 };
    setViewChanged(false);
    const entries = getModelEntries(target);
    variantsRef.current = entries.map(() => null);

    const rebuildSteps = () => {
      const steps: Step[] = [];
      variantsRef.current.forEach((v, i) => {
        if (!v) return;
        if (v.actions.length === 0) steps.push({ variant: i, clip: -1 });
        else v.actions.forEach((_, c) => steps.push({ variant: i, clip: c }));
      });
      stepsRef.current = steps;
    };

    (async () => {
      let mainScale: number | undefined;
      for (let i = 0; i < entries.length; i++) {
        try {
          let loaded;
          try {
            // Cached per file + version: scanning a page again shows its character instantly
            loaded = await loadGlbCached(modelKey(target, i), () =>
              resolveModelForAR(target, i)
            );
          } catch (err) {
            if (i > 0 && err instanceof Error && err.message === 'missing') continue;
            throw err;
          }
          if (cancelled) return;
          const { scene: gltfScene, animations } = loaded;
          // Same scale as the main model: the character keeps its size in every animation
          const { pivot, scale } = normalizeModel(gltfScene, mainScale);
          if (i === 0) mainScale = scale;
          // Each extra animation can have its own starting size (set in the admin panel)
          if (i > 0) {
            const base = target.modelScale || 1;
            pivot.scale.setScalar((target.assets?.[i - 1]?.scale ?? base) / base);
          }
          // Compile shaders and upload textures before the character pops in, so the appear
          // animation (and the first tap on an extra animation) does not stutter
          if (i === 0) setLoadStage('gpu');
          await prepareForGpu(pivot);
          if (cancelled) {
            disposeObject(pivot);
            return;
          }
          pivot.visible = false;
          const mixer = animations.length > 0 ? new THREE.AnimationMixer(gltfScene) : null;
          const actions = mixer ? animations.map((clip) => mixer.clipAction(clip)) : [];
          variantsRef.current[i] = { pivot, mixer, actions };
          root.add(pivot);
          rebuildSteps();
          if (activeVariantRef.current < 0) {
            activateStep(0);
            mainDone = true;
            setLoadingModel(false);
            setLoadError(null); // it made it after all (e.g. after the watchdog gave up)
          }
          if (stepsRef.current.length > 1) {
            setShowHint(true);
            window.setTimeout(() => setShowHint(false), 3500);
          } else if (i === 0 && gestureHintsLeft() > 0) {
            setShowGestureHint(true);
            window.setTimeout(() => setShowGestureHint(false), 4000);
          }
        } catch (err) {
          console.warn('Model load failed:', entries[i]?.id, err);
          if (i === 0) mainDone = true;
          if (i === 0 && !cancelled) {
            setLoadError(err instanceof Error && err.message === 'missing' ? 'missing' : navigator.onLine === false ? 'offline' : 'failed');
            setLoadingModel(false);
          }
        }
      }
      mainDone = true;
      if (!cancelled) setLoadingModel(false);
    })();

    return () => {
      cancelled = true;
      window.clearInterval(watchdog);
    };
  }, [target, retry, activateStep, prepareForGpu]);

  // A model shown from an older copy on the phone (no internet at the time): its new version was
  // downloaded meanwhile, show that one
  useEffect(() => {
    const onUpdated = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      forgetModel(id);
      if (target && getModelEntries(target).some((m) => m.id === id)) setRetry((r) => r + 1);
    };
    window.addEventListener('vv-file-updated', onUpdated);
    return () => window.removeEventListener('vv-file-updated', onUpdated);
  }, [target]);

  useEffect(() => {
    if (loadError !== 'offline' && loadError !== 'failed') return;
    const again = () => setRetry((r) => r + 1);
    window.addEventListener('online', again);
    return () => window.removeEventListener('online', again);
  }, [loadError]);

  // Next pages, prepared in the background once the current character is on screen: their files are
  // stored on the phone (instant and offline later), and the next page's model is also decoded into
  // memory when there is room (not on budget phones), so turning the page shows it at once.
  // One sticker at a time; scanning another sticker cancels the rest.
  useEffect(() => {
    if (!target || loadingModel || loadError || !upcoming?.length) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      for (let n = 0; n < upcoming.length && !cancelled; n++) {
        const next = upcoming[n];
        try {
          await prefetchSticker(next, lang);
          if (cancelled || n > 0 || MEMORY_TIGHT || (!next.customGlbUrl && !next.customGlbFileName)) continue;
          const key = modelKey(next, 0);
          if (isModelCached(key) || modelCacheRoom() < PREFETCH_RESERVE) continue;
          await loadGlbCached(key, () => resolveModelForAR(next, 0));
        } catch (err) {
          console.warn('Prefetch skipped:', next.id, err);
        }
      }
    }, PREFETCH_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [target, upcoming, loadingModel, loadError, lang]);

  // Download progress of the main model while it is fetched from the internet
  useEffect(() => {
    if (!loadingModel || !target) {
      setLoadPercent(null);
      return;
    }
    const url = target.customGlbUrl;
    const timer = window.setInterval(() => {
      const p = downloadProgress(url);
      setLoadPercent(p === null ? null : Math.round(p * 100));
    }, 300);
    return () => window.clearInterval(timer);
  }, [loadingModel, target]);

  // Touching the character: next animation (next clip / next uploaded .glb of the same QR)
  // Only when the sticker has more than one animation; otherwise touching does nothing at all.
  const handleTapObject = useCallback(() => {
    const steps = stepsRef.current;
    if (steps.length < 2) {
      // A single animation: only a 2nd voice of the main animation answers the touch
      if (steps.length === 1 && onTapRef.current?.(0, false)) {
        navigator.vibrate?.(35);
        bounceStartRef.current = performance.now();
      }
      return;
    }
    navigator.vibrate?.(35);
    bounceStartRef.current = performance.now();
    const before = activeVariantRef.current;
    activateStep((stepIndexRef.current + 1) % steps.length);
    setShowHint(false);
    onTapRef.current?.(activeVariantRef.current, activeVariantRef.current !== before);
  }, [activateStep]);

  // Diagnostics overlay, toggled by tapping the sticker name 5 times (see ARScannerOverlay)
  useEffect(() => {
    let timer: number | undefined;
    const toggle = () => {
      if (timer) {
        window.clearInterval(timer);
        timer = undefined;
        setDebugText(null);
        return;
      }
      timer = window.setInterval(() => {
        const now = performance.now();
        const st = statsRef.current;
        st.reads = st.reads.filter((t) => now - t < 1000);
        setDebugText(
          `Pembaca QR: ${barcodeScanner.lastMethod || '-'} · ${st.reads.length} baca/dtk · telat ${Math.round(st.latency)} ms\n` +
            `Pelacak optik: ${qrTracker.isTracking() ? `aktif ✓ ${qrTracker.fps} fps · ${qrTracker.ms.toFixed(0)} ms (${qrTracker.mode}${qrTracker.rotationSince ? ' + gyro' : ''}, ambil frame ${qrTracker.grabMs.toFixed(1)} ms)` : 'menunggu QR'}\n` +
            `Sensor gerak: ${gyroRef.current?.status() ?? '-'} · gambar ${drawFpsRef.current} fps (kamera ${barcodeScanner.cameraFrame.supported ? 'diikuti' : 'tidak terbaca'})`
        );
      }, 250);
    };
    window.addEventListener('vv-debug-toggle', toggle);
    return () => {
      window.removeEventListener('vv-debug-toggle', toggle);
      if (timer) window.clearInterval(timer);
    };
  }, []);

  const markViewChanged = () => {
    const turned = Math.abs(Math.atan2(Math.sin(yawRef.current), Math.cos(yawRef.current))) > 0.05;
    setViewChanged(turned || Math.abs(userScaleRef.current - 1) > 0.03 || Math.abs(viewRef.current.spin) > 0.3);
  };

  const resetView = () => {
    // Back to the start the short way round (no extra full turns), at the sticker's own size
    const view = viewRef.current;
    view.yaw = Math.atan2(Math.sin(view.yaw), Math.cos(view.yaw));
    view.spin = 0;
    yawRef.current = 0;
    userScaleRef.current = 1;
    setViewChanged(false);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    pointerRef.current = { down: true, x: e.clientX, y: e.clientY, t: performance.now(), startX: e.clientX, startY: e.clientY, turning: false };
    viewRef.current.spin = 0; // touching stops a spin
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const p = pointerRef.current;
    if (!p.down || pinchRef.current) return;
    // Only a deliberate sideways swipe turns the character: a resting finger or a hand holding the
    // phone at the screen edge must not make it rotate by itself
    if (!p.turning) {
      const dx = e.clientX - p.startX;
      const dy = e.clientY - p.startY;
      if (Math.abs(dx) < TURN_START_PX || Math.abs(dx) < Math.abs(dy)) return;
      p.turning = true;
      p.x = e.clientX;
      p.t = performance.now();
    }
    const now = performance.now();
    const turn = (e.clientX - p.x) * TURN_PER_PX;
    yawRef.current += turn;
    // Flick speed, for the spin after letting go
    const dt = Math.max(0.008, (now - p.t) / 1000);
    viewRef.current.spin = viewRef.current.spin * 0.6 + (turn / dt) * 0.4;
    p.x = e.clientX;
    p.y = e.clientY;
    p.t = now;
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const p = pointerRef.current;
    p.down = false;
    // A finger that stopped before letting go does not spin; a fast flick keeps turning (capped)
    if (!p.turning || performance.now() - p.t > 80) viewRef.current.spin = 0;
    viewRef.current.spin = THREE.MathUtils.clamp(viewRef.current.spin, -8, 8);
    if (p.turning) {
      markViewChanged(); // a swipe or a two-finger gesture, not a tap
      return;
    }
    const moved = Math.hypot(e.clientX - p.startX, e.clientY - p.startY);
    const root = modelRef.current;
    const camera = cameraRef.current;
    const container = containerRef.current;
    const active = variantsRef.current[activeVariantRef.current];
    if (moved > 12 || !root || !root.visible || !active || !camera || !container) return;

    // Hit when the finger is on the character's on-screen outline box (+ padding for small fingers)
    const rect = container.getBoundingClientRect();
    const box = new THREE.Box3().setFromObject(active.pivot);
    if (box.isEmpty()) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const x of [box.min.x, box.max.x])
      for (const y of [box.min.y, box.max.y])
        for (const z of [box.min.z, box.max.z]) {
          const v = new THREE.Vector3(x, y, z).project(camera);
          const sx = ((v.x + 1) / 2) * rect.width;
          const sy = ((1 - v.y) / 2) * rect.height;
          minX = Math.min(minX, sx); maxX = Math.max(maxX, sx);
          minY = Math.min(minY, sy); maxY = Math.max(maxY, sy);
        }
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    if (px >= minX - TAP_PADDING_PX && px <= maxX + TAP_PADDING_PX && py >= minY - TAP_PADDING_PX && py <= maxY + TAP_PADDING_PX) {
      handleTapObject();
    }
  };

  const twoFingers = (e: React.TouchEvent<HTMLDivElement>) => {
    const [a, b] = [e.touches[0], e.touches[1]];
    return { dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), angle: Math.atan2(b.clientY - a.clientY, b.clientX - a.clientX) };
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2) {
      const f = twoFingers(e);
      pinchRef.current = { dist: Math.max(1, f.dist), angle: f.angle, base: userScaleRef.current };
      pointerRef.current.down = false; // two fingers: no swipe and no tap
      pointerRef.current.turning = true;
      viewRef.current.spin = 0;
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const pinch = pinchRef.current;
    if (e.touches.length === 2 && pinch) {
      const f = twoFingers(e);
      // Pinch: zoom. Twist: turn the character with the fingers (clockwise on screen = clockwise)
      userScaleRef.current = THREE.MathUtils.clamp(pinch.base * (f.dist / pinch.dist), MIN_ZOOM, MAX_ZOOM);
      const twist = Math.atan2(Math.sin(f.angle - pinch.angle), Math.cos(f.angle - pinch.angle));
      yawRef.current -= twist;
      pinch.angle = f.angle;
    }
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length < 2 && pinchRef.current) {
      pinchRef.current = null;
      markViewChanged();
    }
  };

  // Mouse wheel / trackpad (testing in a browser): zoom
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    userScaleRef.current = THREE.MathUtils.clamp(userScaleRef.current * Math.exp(-e.deltaY * 0.0015), MIN_ZOOM, MAX_ZOOM);
    markViewChanged();
  };

  return (
    <div
      className="absolute inset-0 z-20 select-none touch-none"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => (pointerRef.current.down = false)}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
      onWheel={handleWheel}
    >
      <div ref={containerRef} className="w-full h-full" />

      {loadingModel && qrAnchor && (
        <div className="absolute bottom-24 left-1/2 -translate-x-1/2 flex items-center gap-2 bg-black/60 px-3 py-1.5 rounded-full text-white">
          <div className="w-4 h-4 border-2 border-emerald-400 border-t-transparent rounded-full animate-spin" />
          <p className="text-[11px] font-semibold text-emerald-300">
            {loadPercent !== null ? `${tr('loadingModel')} ${loadPercent}%` : tr(loadStage === 'gpu' ? 'preparingModel' : 'openingModel')}
          </p>
        </div>
      )}

      {loadError && qrAnchor && (
        <button
          onPointerUp={(e) => e.stopPropagation()}
          onClick={() => loadError !== 'missing' && setRetry((r) => r + 1)}
          className="absolute bottom-24 left-1/2 -translate-x-1/2 flex items-center gap-2 bg-black/70 px-3 py-1.5 rounded-full text-amber-300 text-[11px] font-semibold"
        >
          <AlertTriangle className="w-3.5 h-3.5" />
          <span>
            {tr(
              loadError === 'missing'
                ? 'modelMissing'
                : loadError === 'offline'
                  ? 'modelOffline'
                  : loadError === 'heavy'
                    ? 'modelTooHeavy'
                    : 'modelFailed'
            )}
          </span>
          {loadError !== 'missing' && <RotateCw className="w-3.5 h-3.5" />}
        </button>
      )}

      {noWebgl && (
        <div className="absolute bottom-24 left-4 right-4 mx-auto flex max-w-sm items-center gap-2 rounded-2xl bg-black/70 px-3 py-2 text-[11px] font-semibold text-amber-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{tr('noWebgl')}</span>
        </div>
      )}

      {debugText && (
        <pre className="absolute bottom-6 left-3 right-3 whitespace-pre-wrap rounded-xl bg-black/75 px-3 py-2 text-[11px] leading-snug text-lime-300 pointer-events-none">
          {debugText}
        </pre>
      )}

      {viewChanged && qrAnchor && (
        <button
          onPointerDown={(e) => e.stopPropagation()}
          onPointerUp={(e) => e.stopPropagation()}
          onTouchStart={(e) => e.stopPropagation()}
          onClick={resetView}
          className="absolute bottom-24 right-4 flex items-center gap-1.5 bg-black/60 px-3 py-2 rounded-full border border-white/15 text-white text-[11px] font-semibold shadow-lg active:scale-95"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          {tr('resetView')}
        </button>
      )}

      {showGestureHint && qrAnchor && !showHint && (
        <div className="absolute top-[calc(4.5rem+var(--sat))] left-1/2 -translate-x-1/2 bg-black/70 px-3 py-1.5 rounded-full border border-white/10 text-white/90 text-[11px] shadow-lg flex items-center gap-1.5 whitespace-nowrap">
          <Hand className="w-3.5 h-3.5 text-emerald-400 animate-bounce" />
          <span>{tr('gestureHint')}</span>
        </div>
      )}

      {showHint && qrAnchor && (
        <div className="absolute top-[calc(4.5rem+var(--sat))] left-1/2 -translate-x-1/2 bg-black/70 px-3 py-1.5 rounded-full border border-white/10 text-white/90 text-[11px] shadow-lg flex items-center gap-1.5">
          <Hand className="w-3.5 h-3.5 text-emerald-400 animate-bounce" />
          <span>{tr('tapToChange')}</span>
        </div>
      )}
    </div>
  );
};
