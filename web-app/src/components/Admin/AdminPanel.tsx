import React, { useEffect, useState } from 'react';
import { ARQRTarget, ARQRTargetAsset } from '../../types/arBook';
import { ARDatabase, audioKey, PICTURE_SLOTS, PictureSlot, pictureKey, pictureOf, resolveAudioSource, resolvePictureSource, secondVoiceOwner, voiceOf, voicesOfOwner } from '../../services/db';
import { VOICE_LANGS, VoiceLang } from '../../types/arBook';
import { exportContentPack, importContentPack, markPackStickerDeleted, pendingDeletionCount, saveFileToDevice } from '../../services/contentPack';
import { isUnpublished, lastPublishedAt } from '../../services/cloudPublish';
import { CLOUD_PUBLISH_ENABLED } from '../../services/cloudConfig';
import { soundService } from '../../services/soundService';
import { GlbViewerPreview } from './GlbViewerPreview';
import { Flag } from '../Common/Flag';
import { CloudPublishCard } from './CloudPublishCard';
import { sha256Hex } from '../../services/cloudConfig';
import { currentRoute, leaveRoute, pushRoute, replaceRoute } from '../../utils/route';
import {
  Plus,
  Trash2,
  Edit,
  Save,
  Upload,
  RefreshCw,
  Box,
  X,
  Camera,
  CheckCircle,
  Music,
  Play,
  Square,
  QrCode,
  AlertCircle,
  Layers,
  Printer,
  PackageOpen,
  PackagePlus,
  ChevronUp,
  ChevronDown,
  Image as ImageIcon,
} from 'lucide-react';

interface AdminPanelProps {
  targets: ARQRTarget[];
  onRefreshTargets: () => Promise<void>;
  onClose: () => void;
  onTestCamera: () => void;
  onOpenPrintModal: () => void;
}

interface PendingFile {
  data: ArrayBuffer;
  name: string;
}

const VOICE_LABELS: Record<VoiceLang, { flag: string; label: string }> = {
  id: { flag: '🇮🇩', label: 'Indonesia' },
  en: { flag: '🇬🇧', label: 'English' },
  tl: { flag: '🇵🇭', label: 'Filipino' },
};

// Models bigger than this are compressed automatically on upload
const COMPRESS_ABOVE = 5 * 1024 * 1024;
// Most QR slots made at once (see "Slot QR")
const MAX_SLOTS = 100;

/** QR text of sticker number n: VV-01 … VV-99, then VV-100 … */
function qrCodeFor(n: number): string {
  return `VV-${String(n).padStart(2, '0')}`;
}

/** A sticker without any model yet (a QR slot made in advance). */
function isEmptySlot(t: ARQRTarget): boolean {
  return !t.customGlbFileName && !t.customGlbUrl && !(t.assets && t.assets.length > 0);
}
// Models bigger than this (after compression) cannot be opened on many children's phones
const TOO_HEAVY_MB = 40;

const GLB_ACCEPT = '.glb,model/gltf-binary,application/octet-stream';

const DeletePasswordField: React.FC<{ value: string; error: string | null; onChange: (v: string) => void; onEnter: () => void }> = ({
  value,
  error,
  onChange,
  onEnter,
}) => (
  <div className="mb-4 text-left">
    <label className="text-[11px] font-semibold text-slate-300">Kata sandi hapus</label>
    <input
      type="password"
      autoFocus
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => e.key === 'Enter' && onEnter()}
      className="mt-1 w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm text-white focus:outline-hidden focus:border-rose-500"
    />
    {error && <p className="mt-1 text-[11px] font-semibold text-rose-400">{error}</p>}
  </div>
);

// Deleting a sticker, an animation or a voice asks for the delete password. Only its SHA-256 is in
// the app; it is a guard against deleting by accident, not a security boundary (that is the
// admin login for publishing).
const DELETE_PASSWORD_SHA256 = '4176a9032c2792c09bf2964cc5012878bba2293bdef7d3fb4c2c0f93742f2768';

async function checkDeletePassword(pw: string): Promise<boolean> {
  return (await sha256Hex(new TextEncoder().encode(pw.trim()))) === DELETE_PASSWORD_SHA256;
}

/** Stores a picked picture at most 1024 px (long side) as JPEG: plenty for recognition, small to publish. */
async function shrinkPicture(file: Blob): Promise<ArrayBuffer> {
  const bitmap = await createImageBitmap(file);
  const s = Math.min(1, 1024 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * s));
  canvas.height = Math.max(1, Math.round(bitmap.height * s));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no canvas');
  ctx.fillStyle = '#fff'; // transparent PNG areas print as white paper
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
  if (!blob) throw new Error('encode failed');
  return blob.arrayBuffer();
}

/** How well a picture can be recognised by the camera: by the number of distinct corner features. */
async function pictureQualityOf(blob: Blob): Promise<'good' | 'fair' | 'poor'> {
  const { buildReference, toGray, REF_SIZE } = await import('../../utils/imageFeatures');
  const bitmap = await createImageBitmap(blob);
  const s = REF_SIZE / Math.max(bitmap.width, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * s));
  canvas.height = Math.max(1, Math.round(bitmap.height * s));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return 'fair';
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const ref = buildReference(toGray(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height));
  const n = ref.frontal;
  return n >= 900 ? 'good' : n >= 400 ? 'fair' : 'poor';
}

export const AdminPanel: React.FC<AdminPanelProps> = ({
  targets,
  onRefreshTargets,
  onClose,
  onTestCamera,
  onOpenPrintModal,
}) => {
  const [editingTarget, setEditingTarget] = useState<ARQRTarget | null>(null);
  const [isCreatingNew, setIsCreatingNew] = useState<boolean>(false);
  const [searchTerm, setSearchTerm] = useState<string>('');
  // Changes saved here but not published: other devices (and the children's phones) do not see them
  const [publishedAt, setPublishedAt] = useState<number>(lastPublishedAt);
  const [pendingDeletions, setPendingDeletions] = useState<number>(pendingDeletionCount);
  const unpublishedCount = CLOUD_PUBLISH_ENABLED ? targets.filter((t) => isUnpublished(t, publishedAt)).length + pendingDeletions : 0;
  // "QR slots": empty stickers made in advance so their QR codes can be printed in the book before
  // the 3D models exist; a model uploaded later keeps the same QR code
  const [slotDialog, setSlotDialog] = useState<boolean>(false);
  const [slotCount, setSlotCount] = useState<number>(10);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [deleteTarget, setDeleteTarget] = useState<ARQRTarget | null>(null);
  // Password prompt before deleting an animation or a voice
  const [pwPrompt, setPwPrompt] = useState<{ title: string; run: () => void } | null>(null);
  const [deletePw, setDeletePw] = useState<string>('');
  const [deletePwError, setDeletePwError] = useState<string | null>(null);

  // Files picked in the form; written to storage only when the sticker is saved
  const [pendingMain, setPendingMain] = useState<PendingFile | null>(null);
  const [pendingExtras, setPendingExtras] = useState<Record<string, PendingFile>>({});
  const [removedExtraIds, setRemovedExtraIds] = useState<string[]>([]);
  const [compressing, setCompressing] = useState<string | null>(null);
  // Seconds the compression has been running (big models take a while: show it is still working)
  const [compressSeconds, setCompressSeconds] = useState(0);
  const isCompressing = compressing !== null;
  useEffect(() => {
    setCompressSeconds(0);
    if (!isCompressing) return;
    const start = Date.now();
    const timer = window.setInterval(() => setCompressSeconds(Math.round((Date.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [isCompressing]);
  const [autoCompress, setAutoCompress] = useState<boolean>(() => {
    try {
      return localStorage.getItem('vv_auto_compress') !== 'off';
    } catch {
      return true;
    }
  });
  // Optional: fewer triangles for the static surroundings of big scenes (characters stay untouched)
  const [lightenScenery, setLightenScenery] = useState<boolean>(() => {
    try {
      return localStorage.getItem('vv_lighten_scenery') === 'on';
    } catch {
      return false;
    }
  });
  const [pendingVoices, setPendingVoices] = useState<Partial<Record<VoiceLang, PendingFile>>>({});
  const [removedVoices, setRemovedVoices] = useState<VoiceLang[]>([]);
  const [playingVoice, setPlayingVoice] = useState<VoiceLang | null>(null);
  // Voices besides the main one (main animation's 2nd voice, extra animations' own voices), keyed
  // "<owner>|<lang>" (owner: secondVoiceOwner(id) or the extra animation's id)
  const [pendingOwnerVoices, setPendingOwnerVoices] = useState<Record<string, PendingFile>>({});
  const [removedOwnerVoices, setRemovedOwnerVoices] = useState<string[]>([]);
  const [playingOwnerVoice, setPlayingOwnerVoice] = useState<string | null>(null);
  // Picture tracking, per design (a sticker can have two, e.g. two editions of the book): picture
  // picked in the form (saved with the sticker), removal, preview and how well it can be recognised
  const [pendingPictures, setPendingPictures] = useState<Partial<Record<PictureSlot, PendingFile>>>({});
  const [removedPictures, setRemovedPictures] = useState<PictureSlot[]>([]);
  const [picturePreviews, setPicturePreviews] = useState<Partial<Record<PictureSlot, string>>>({});
  const [pictureQualities, setPictureQualities] = useState<Partial<Record<PictureSlot, 'good' | 'fair' | 'poor'>>>({});

  const filteredTargets = targets.filter(
    (t) =>
      t.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      t.qrCode.toLowerCase().includes(searchTerm.toLowerCase())
  );

  const showNotice = (msg: string) => {
    setSaveNotice(msg);
    window.setTimeout(() => setSaveNotice(null), 4000);
  };

  const resetForm = () => {
    setPendingMain(null);
    setPendingExtras({});
    setRemovedExtraIds([]);
    setPendingVoices({});
    setRemovedVoices([]);
    setPendingOwnerVoices({});
    setRemovedOwnerVoices([]);
    setPendingPictures({});
    setRemovedPictures([]);
    setFormError(null);
    soundService.stopAudio();
    setPlayingVoice(null);
    setPlayingOwnerVoice(null);
  };

  const closeFormNow = () => {
    resetForm();
    setEditingTarget(null);
  };

  // The open form is part of the URL (#/admin/edit/<id>, #/admin/new): a refresh reopens it and
  // the browser/Android back button closes it instead of leaving the admin page
  const isFormRoute = (route: string) => route.startsWith('/admin/edit/') || route === '/admin/new';

  const closeForm = () => {
    // Going back fires popstate, which closes the form below
    if (isFormRoute(currentRoute()) && leaveRoute('/admin')) return;
    closeFormNow();
  };

  /** The next `count` unused QR numbers (VV-01, VV-02… continuing after the highest one used). */
  const nextQrNumbers = (count: number): number[] => {
    const used = new Set(targets.map((t) => t.qrCode.trim().toLowerCase()));
    const highest = targets.reduce((m, t) => {
      const n = /^vv-(\d+)$/i.exec(t.qrCode.trim());
      return n ? Math.max(m, parseInt(n[1], 10)) : m;
    }, 0);
    const out: number[] = [];
    for (let n = highest + 1; out.length < count; n++) if (!used.has(qrCodeFor(n).toLowerCase())) out.push(n);
    return out;
  };

  const handleCreateSlots = async () => {
    const count = Math.max(1, Math.min(MAX_SLOTS, Math.round(slotCount) || 1));
    const numbers = nextQrNumbers(count);
    setIsBusy(true);
    try {
      const now = Date.now();
      for (let i = 0; i < numbers.length; i++) {
        const n = numbers[i];
        await ARDatabase.saveTarget({
          id: `slot-${now}-${n}`,
          name: `Halaman ${n}`,
          qrCode: qrCodeFor(n),
          bookPage: n,
          assets: [],
          modelScale: 1.0,
          elevationOffset: 0,
          voices: {},
          autoPlayAudio: true,
          source: 'local',
          createdAt: now + i,
          updatedAt: now + i,
        });
      }
      await onRefreshTargets();
      setSlotDialog(false);
      showNotice(
        `${numbers.length} slot QR dibuat (${qrCodeFor(numbers[0])} s/d ${qrCodeFor(numbers[numbers.length - 1])}). ` +
          'Cetak lewat tombol Cetak QR; model & suara bisa diunggah kapan saja tanpa mengubah QR.'
      );
    } catch (err) {
      console.error('Slot creation failed:', err);
      showNotice('Gagal membuat slot QR. Coba lagi.');
    } finally {
      setIsBusy(false);
    }
  };

  const handleStartCreate = () => {
    const usedCodes = new Set(targets.map((t) => t.qrCode.trim().toLowerCase()));
    let nextNum = targets.length + 1;
    while (usedCodes.has(`vv-${String(nextNum).padStart(2, '0')}`)) nextNum++;
    resetForm();
    setEditingTarget({
      id: `target-${Date.now()}`,
      name: `Stiker 3D Halaman ${nextNum}`,
      qrCode: `VV-${String(nextNum).padStart(2, '0')}`,
      bookPage: nextNum,
      assets: [],
      modelScale: 1.0,
      elevationOffset: 0,
      voices: {},
      autoPlayAudio: true,
      source: 'local',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    setIsCreatingNew(true);
    pushRoute('/admin/new');
  };

  const handleEdit = (target: ARQRTarget) => {
    resetForm();
    const copy: ARQRTarget = JSON.parse(JSON.stringify(target));
    // Legacy single voice becomes the Indonesian voice
    const legacy = voiceOf(copy, 'id');
    copy.voices = { ...(copy.voices || {}), ...(legacy ? { id: legacy } : {}) };
    delete copy.hasCustomAudio;
    delete copy.customAudioName;
    delete copy.audioUrl;
    setEditingTarget(copy);
    setIsCreatingNew(false);
    pushRoute(`/admin/edit/${encodeURIComponent(target.id)}`);
  };

  const hasOpenForm = editingTarget !== null;
  useEffect(() => {
    const onPop = () => {
      if (hasOpenForm && !isFormRoute(currentRoute())) closeFormNow();
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasOpenForm]);

  // After a refresh: reopen the form the URL points at once the stickers are loaded
  const [routeRestored, setRouteRestored] = useState(false);
  useEffect(() => {
    if (routeRestored) return;
    const route = currentRoute();
    if (route === '/admin/new') {
      setRouteRestored(true);
      handleStartCreate();
      return;
    }
    if (!route.startsWith('/admin/edit/')) {
      setRouteRestored(true);
      return;
    }
    const id = decodeURIComponent(route.slice('/admin/edit/'.length));
    const found = targets.find((t) => t.id === id);
    if (found) {
      setRouteRestored(true);
      handleEdit(found);
    } else if (targets.length > 0) {
      // The sticker no longer exists (deleted on another device)
      setRouteRestored(true);
      replaceRoute('/admin');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targets, routeRestored]);

  const readFile = async (e: React.ChangeEvent<HTMLInputElement>): Promise<PendingFile | null> => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return null;
    return { data: await file.arrayBuffer(), name: file.name };
  };

  const isGlb = (f: PendingFile) => {
    const head = new Uint8Array(f.data, 0, Math.min(4, f.data.byteLength));
    return String.fromCharCode(...head) === 'glTF';
  };

  // Big models are slow to download on kids' phones and fill up their storage
  const sizeWarning = (f: PendingFile) => {
    const mb = f.data.byteLength / 1048576;
    // Measured: opening a 114 MB model takes ~900 MB of memory, the same scene compressed to 24 MB
    // ~240 MB. Above TOO_HEAVY_MB many children's phones cannot open the model at all.
    if (mb > TOO_HEAVY_MB) {
      return (
        `Model ${mb.toFixed(0)} MB terlalu berat: banyak HP anak tidak sanggup membukanya (tertahan "memuat" lalu gagal). ` +
        'Unggah dari menu admin di browser laptop agar kompresi berhasil, atau kecilkan tekstur (maks. 2048 px) dan jumlah poligon di Blender.'
      );
    }
    return mb > 15
      ? `Model masih ${mb.toFixed(1)} MB setelah dikompres. Masih bisa dipublikasikan (dipecah otomatis), tapi unduhan untuk anak akan lama.`
      : null;
  };

  /**
   * Big models are compressed in the app (textures → WebP max 2048 px, Meshopt geometry) with a
   * quality check on every texture, so they download fast on kids' phones and look the same.
   */
  const maybeCompress = async (f: PendingFile): Promise<PendingFile> => {
    if (!autoCompress || f.data.byteLength < COMPRESS_ABOVE) return f;
    // Compressing needs ~5x the file size in memory: on a phone with little memory a very big model
    // would run for minutes and then fail (looking like a hang). Say so right away instead.
    const deviceGb = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    if (deviceGb !== undefined && deviceGb <= 4 && f.data.byteLength > TOO_HEAVY_MB * 1048576) {
      showNotice(
        `File ${(f.data.byteLength / 1048576).toFixed(0)} MB terlalu besar untuk dikompres di perangkat ini. ` +
          'Unggah dari menu admin di browser laptop agar dikompres, lalu publikasikan dari sana.'
      );
      return f;
    }
    setCompressing('Mengompres model…');
    try {
      const { compressGlb } = await import('../../utils/glbCompress');
      const res = await compressGlb(f.data, (msg) => setCompressing(msg), { simplifyScenery: lightenScenery });
      if (res.after < res.before) {
        const kept = res.textures.filter((t) => t.to === 'unchanged').length;
        showNotice(
          `Model dikompres: ${(res.before / 1048576).toFixed(1)} MB → ${(res.after / 1048576).toFixed(1)} MB, kualitas terjaga` +
            (res.trianglesAfter < res.trianglesBefore
              ? `; segitiga ${Math.round(res.trianglesBefore / 1000)}rb → ${Math.round(res.trianglesAfter / 1000)}rb (lebih ringan di HP)`
              : '') +
            (kept > 0 ? ` (${kept} tekstur dibiarkan asli agar tidak turun kualitas)` : '')
        );
        return { data: res.data, name: f.name };
      }
      return f;
    } catch (err) {
      console.warn('Compression failed, keeping the original:', err);
      // Usually the device ran out of memory: compressing a big model needs ~5x its size in memory
      showNotice(
        f.data.byteLength > TOO_HEAVY_MB * 1048576
          ? 'Model tidak bisa dikompres di perangkat ini (memori kurang), file asli dipakai. Unggah dari browser laptop agar dikompres.'
          : 'Model tidak bisa dikompres, file asli dipakai.'
      );
      return f;
    } finally {
      setCompressing(null);
    }
  };

  const handleGlbUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    let f = await readFile(e);
    if (!f || !editingTarget) return;
    if (!isGlb(f)) {
      setFormError('File bukan model .GLB yang valid. Ekspor model sebagai glTF Binary (.glb).');
      return;
    }
    f = await maybeCompress(f);
    setPendingMain(f);
    setEditingTarget({ ...editingTarget, customGlbFileName: f.name, customGlbUrl: undefined });
    setFormError(sizeWarning(f));
  };

  const handleAddExtraGlb = async (e: React.ChangeEvent<HTMLInputElement>) => {
    let f = await readFile(e);
    if (!f || !editingTarget) return;
    if (!isGlb(f)) {
      setFormError('File bukan model .GLB yang valid.');
      return;
    }
    f = await maybeCompress(f);
    const subId = `${editingTarget.id}_sub_${Date.now()}`;
    const asset: ARQRTargetAsset = { id: subId, name: f.name.replace(/\.[^/.]+$/, ''), fileName: f.name };
    setPendingExtras({ ...pendingExtras, [subId]: f });
    setEditingTarget({ ...editingTarget, assets: [...(editingTarget.assets || []), asset] });
    setFormError(sizeWarning(f));
  };

  const handleMoveExtraAsset = (index: number, dir: -1 | 1) => {
    if (!editingTarget?.assets) return;
    const list = [...editingTarget.assets];
    const j = index + dir;
    if (j < 0 || j >= list.length) return;
    [list[index], list[j]] = [list[j], list[index]];
    setEditingTarget({ ...editingTarget, assets: list });
  };

  const handleExtraAssetScale = (assetId: string, scale: number) => {
    if (!editingTarget) return;
    setEditingTarget({
      ...editingTarget,
      assets: (editingTarget.assets || []).map((a) => (a.id === assetId ? { ...a, scale } : a)),
    });
  };

  const askDeletePassword = (title: string, run: () => void) => {
    setDeletePw('');
    setDeletePwError(null);
    setPwPrompt({ title, run });
  };

  const confirmPwPrompt = async () => {
    if (!pwPrompt) return;
    if (!(await checkDeletePassword(deletePw))) {
      setDeletePwError('Kata sandi hapus salah.');
      return;
    }
    pwPrompt.run();
    setPwPrompt(null);
    setDeletePw('');
  };

  const handleRemoveExtraAsset = (assetId: string) => {
    if (!editingTarget) return;
    const rest = { ...pendingExtras };
    delete rest[assetId];
    setPendingExtras(rest);
    setRemovedExtraIds([...removedExtraIds, assetId]);
    setEditingTarget({ ...editingTarget, assets: (editingTarget.assets || []).filter((a) => a.id !== assetId) });
  };

  const handleVoiceUpload = async (lang: VoiceLang, e: React.ChangeEvent<HTMLInputElement>) => {
    const f = await readFile(e);
    if (!f || !editingTarget) return;
    soundService.stopAudio();
    setPlayingVoice(null);
    setPendingVoices({ ...pendingVoices, [lang]: f });
    setRemovedVoices(removedVoices.filter((l) => l !== lang));
    setEditingTarget({ ...editingTarget, voices: { ...(editingTarget.voices || {}), [lang]: { name: f.name } } });
  };

  const handleVoiceRemove = (lang: VoiceLang) => {
    if (!editingTarget) return;
    soundService.stopAudio();
    setPlayingVoice(null);
    const pending = { ...pendingVoices };
    delete pending[lang];
    setPendingVoices(pending);
    setRemovedVoices([...removedVoices, lang]);
    const voices = { ...(editingTarget.voices || {}) };
    delete voices[lang];
    // Stickers from before languages keep their only voice in legacy fields (= Indonesian): clear
    // them too, otherwise the removed voice still plays
    const legacy = lang === 'id' ? { hasCustomAudio: false, customAudioName: undefined, audioUrl: undefined } : {};
    setEditingTarget({ ...editingTarget, ...legacy, voices });
  };

  /** Sets (or removes) one voice of an owner in the form: the 2nd voice or an extra animation's voice. */
  const setOwnerVoice = (owner: string, lang: VoiceLang, voice: { name: string } | null) => {
    if (!editingTarget) return;
    const next = (cur: Partial<Record<VoiceLang, { name: string }>> | undefined) => {
      const v = { ...(cur || {}) };
      if (voice) v[lang] = voice;
      else delete v[lang];
      return Object.keys(v).length > 0 ? v : undefined;
    };
    if (owner === secondVoiceOwner(editingTarget.id)) {
      setEditingTarget({ ...editingTarget, voices2: next(editingTarget.voices2) });
    } else {
      setEditingTarget({
        ...editingTarget,
        assets: (editingTarget.assets || []).map((a) => (a.id === owner ? { ...a, voices: next(a.voices) } : a)),
      });
    }
  };

  const handleOwnerVoiceUpload = async (owner: string, lang: VoiceLang, e: React.ChangeEvent<HTMLInputElement>) => {
    const f = await readFile(e);
    if (!f || !editingTarget) return;
    soundService.stopAudio();
    setPlayingOwnerVoice(null);
    const key = `${owner}|${lang}`;
    setPendingOwnerVoices({ ...pendingOwnerVoices, [key]: f });
    setRemovedOwnerVoices(removedOwnerVoices.filter((k) => k !== key));
    setOwnerVoice(owner, lang, { name: f.name });
  };

  const handleOwnerVoiceRemove = (owner: string, lang: VoiceLang) => {
    soundService.stopAudio();
    setPlayingOwnerVoice(null);
    const key = `${owner}|${lang}`;
    const pending = { ...pendingOwnerVoices };
    delete pending[key];
    setPendingOwnerVoices(pending);
    setRemovedOwnerVoices([...removedOwnerVoices, key]);
    setOwnerVoice(owner, lang, null);
  };

  const handleOwnerVoicePreview = async (owner: string, lang: VoiceLang) => {
    soundService.stopAudio();
    setPlayingVoice(null);
    const key = `${owner}|${lang}`;
    if (playingOwnerVoice === key) {
      setPlayingOwnerVoice(null);
      return;
    }
    if (!editingTarget) return;
    const src = pendingOwnerVoices[key]?.data ?? (await resolveAudioSource(editingTarget, lang, owner));
    if (src) {
      soundService.playManualAudio(src);
      setPlayingOwnerVoice(key);
    }
  };

  /** Rows to pick / test / remove one owner's voice in the 3 languages. */
  const renderOwnerVoices = (owner: string) =>
    VOICE_LANGS.map((lang) => {
      const voice = editingTarget ? voicesOfOwner(editingTarget, owner)?.[lang] : undefined;
      const key = `${owner}|${lang}`;
      return (
        <div key={key} className="flex items-center justify-between gap-2 px-2 py-1 bg-slate-900 rounded-lg border border-slate-800">
          <div className="flex items-center gap-2 overflow-hidden text-xs min-w-0">
            <Flag lang={lang} className="h-3.5 w-5" title={VOICE_LABELS[lang].label} />
            <label className="cursor-pointer px-2 py-0.5 bg-sky-700 hover:bg-sky-600 text-white rounded-md text-[10px] font-semibold shrink-0">
              {voice ? 'Ganti' : 'Pilih'}
              <input type="file" accept="audio/*,.mp3,.wav,.ogg,.m4a" onChange={(e) => handleOwnerVoiceUpload(owner, lang, e)} className="hidden" />
            </label>
            <span className="text-[10px] text-slate-400 truncate">
              {voice ? voice.name : 'Belum ada'}
              {pendingOwnerVoices[key] ? ' (belum disimpan)' : ''}
            </span>
          </div>
          {voice && (
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => handleOwnerVoicePreview(owner, lang)}
                className="p-1 rounded-md bg-slate-800 hover:bg-slate-700 text-sky-400 flex items-center gap-1 text-[10px]"
              >
                {playingOwnerVoice === key ? <Square className="w-3 h-3 fill-sky-400" /> : <Play className="w-3 h-3 fill-sky-400" />}
                {playingOwnerVoice === key ? 'Stop' : 'Tes'}
              </button>
              <button
                type="button"
                onClick={() => askDeletePassword(`Hapus suara ${lang.toUpperCase()}?`, () => handleOwnerVoiceRemove(owner, lang))}
                className="p-1 rounded-md bg-slate-800 hover:bg-rose-900/40 text-slate-400 hover:text-rose-400"
                title="Hapus suara"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          )}
        </div>
      );
    });

  const handleVoicePreview = async (lang: VoiceLang) => {
    soundService.stopAudio();
    setPlayingOwnerVoice(null);
    if (playingVoice === lang) {
      setPlayingVoice(null);
      return;
    }
    if (!editingTarget) return;
    const src = pendingVoices[lang]?.data ?? (await resolveAudioSource(editingTarget, lang));
    if (src) {
      soundService.playManualAudio(src);
      setPlayingVoice(lang);
    }
  };

  // Preview + recognition quality of the form's pictures (picked now, or stored with the sticker)
  const editingId = editingTarget?.id;
  const pictureState = editingTarget ? PICTURE_SLOTS.map((slot) => !!pictureOf(editingTarget, slot)).join() : '';
  useEffect(() => {
    setPicturePreviews({});
    setPictureQualities({});
    if (!editingId || !editingTarget) return;
    let cancelled = false;
    const urls: string[] = [];
    for (const slot of PICTURE_SLOTS) {
      if (!pictureOf(editingTarget, slot)) continue;
      (async () => {
        const src = pendingPictures[slot]?.data ?? (await resolvePictureSource(editingTarget, slot));
        if (!src || cancelled) return;
        const blob = typeof src === 'string' ? await (await fetch(src)).blob() : src instanceof Blob ? src : new Blob([src]);
        if (cancelled) return;
        const url = URL.createObjectURL(blob);
        urls.push(url);
        setPicturePreviews((prev) => ({ ...prev, [slot]: url }));
        const quality = await pictureQualityOf(blob);
        if (!cancelled) setPictureQualities((prev) => ({ ...prev, [slot]: quality }));
      })().catch(() => undefined);
    }
    return () => {
      cancelled = true;
      urls.forEach((u) => URL.revokeObjectURL(u));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingId, pictureState, pendingPictures]);

  const pictureField = (slot: PictureSlot) => (slot === 1 ? 'picture' : 'picture2');

  const handlePictureUpload = async (slot: PictureSlot, e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !editingTarget) return;
    try {
      const data = await shrinkPicture(file);
      const name = `${file.name.replace(/\.[^/.]+$/, '') || 'gambar'}.jpg`;
      setPendingPictures((prev) => ({ ...prev, [slot]: { data, name } }));
      setRemovedPictures((prev) => prev.filter((x) => x !== slot));
      setEditingTarget({ ...editingTarget, [pictureField(slot)]: { name } });
    } catch {
      setFormError('Gambar tidak bisa dibaca. Gunakan file JPG atau PNG.');
    }
  };

  const handlePictureRemove = (slot: PictureSlot) => {
    if (!editingTarget) return;
    setPendingPictures((prev) => {
      const next = { ...prev };
      delete next[slot];
      return next;
    });
    setRemovedPictures((prev) => [...prev.filter((x) => x !== slot), slot]);
    setEditingTarget({ ...editingTarget, [pictureField(slot)]: undefined });
  };

  const handleSave = async () => {
    if (!editingTarget) return;
    const code = (editingTarget.qrCode || '').trim();
    if (!code) {
      setFormError('Kode QR wajib diisi (misalnya: VV-01)');
      return;
    }
    const duplicate = targets.find((t) => t.id !== editingTarget.id && t.qrCode.trim().toLowerCase() === code.toLowerCase());
    if (duplicate) {
      setFormError(`Kode QR "${code}" sudah dipakai oleh "${duplicate.name}". Gunakan kode lain.`);
      return;
    }
    const url = (editingTarget.customGlbUrl || '').trim();
    const hasStoredModel = !isCreatingNew && !!(await ARDatabase.getAssetBlob(editingTarget.id));
    // No model yet: saved as a QR slot (the code can be printed now, the model uploaded later)
    const emptySlot = !pendingMain && !url && !hasStoredModel && !(editingTarget.assets || []).length;

    setIsBusy(true);
    setFormError(null);
    try {
      let mirrorWarning = '';
      if (pendingMain) {
        await ARDatabase.saveAssetBlob(editingTarget.id, pendingMain.data, pendingMain.name);
      } else if (url.startsWith('http')) {
        // Download the online model once so it also works offline
        try {
          const res = await fetch(url);
          if (!res.ok) throw new Error(String(res.status));
          await ARDatabase.saveAssetBlob(editingTarget.id, await res.arrayBuffer(), editingTarget.customGlbFileName || `${editingTarget.id}.glb`);
        } catch {
          mirrorWarning = ' (Tautan GLB belum bisa diunduh untuk mode offline — periksa tautan / koneksi.)';
        }
      }
      for (const [id, f] of Object.entries(pendingExtras)) {
        await ARDatabase.saveAssetBlob(id, f.data, f.name);
      }
      if (removedExtraIds.length > 0) await ARDatabase.deleteStoredFiles(removedExtraIds);
      for (const [lang, f] of Object.entries(pendingVoices) as Array<[VoiceLang, PendingFile]>) {
        await ARDatabase.saveAudioBlob(editingTarget.id, f.data, f.name, undefined, lang);
      }
      if (removedVoices.length > 0) await ARDatabase.deleteAssetKeys(removedVoices.map((l) => audioKey(editingTarget.id, l)));
      // 2nd voice and extra animations' voices (an extra animation removed here took its voices with it)
      const liveOwners = new Set([secondVoiceOwner(editingTarget.id), ...(editingTarget.assets || []).map((a) => a.id)]);
      for (const [key, f] of Object.entries(pendingOwnerVoices)) {
        const [owner, lang] = key.split('|') as [string, VoiceLang];
        if (liveOwners.has(owner)) await ARDatabase.saveAudioBlob(owner, f.data, f.name, undefined, lang);
      }
      const removedKeys = removedOwnerVoices
        .map((k) => k.split('|') as [string, VoiceLang])
        .filter(([owner]) => liveOwners.has(owner))
        .map(([owner, lang]) => audioKey(owner, lang));
      if (removedKeys.length > 0) await ARDatabase.deleteAssetKeys(removedKeys);
      for (const slot of PICTURE_SLOTS) {
        const f = pendingPictures[slot];
        if (f) await ARDatabase.saveAssetBlob(pictureKey(editingTarget.id, slot), f.data, f.name);
        else if (removedPictures.includes(slot)) await ARDatabase.deleteAssetKeys([pictureKey(editingTarget.id, slot)]);
      }

      await ARDatabase.saveTarget({
        ...editingTarget,
        name: (editingTarget.name || '').trim() || `Stiker ${code}`,
        qrCode: code,
        customGlbUrl: url || undefined,
        // Edited on this device: keep it, even if a content pack ships the same sticker
        source: 'local',
      });
      await onRefreshTargets();
      showNotice(
        emptySlot
          ? 'Slot QR tersimpan tanpa model. QR-nya sudah bisa dicetak; unggah model kapan saja, kodenya tetap sama.'
          : `Stiker QR tersimpan di perangkat ini.${mirrorWarning}` +
              (CLOUD_PUBLISH_ENABLED ? ' Tekan Publikasikan agar tampil di perangkat lain & HP anak.' : '')
      );
      closeForm();
    } catch (err) {
      console.error('Save error:', err);
      setFormError('Gagal menyimpan. Pastikan memori perangkat cukup lalu coba lagi.');
    } finally {
      setIsBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    if (!(await checkDeletePassword(deletePw))) {
      setDeletePwError('Kata sandi hapus salah.');
      return;
    }
    setDeletePw('');
    setDeletePwError(null);
    // A published sticker is also in the online list: without this, the next sync installs it again
    const published = deleteTarget.source === 'pack';
    if (published) {
      markPackStickerDeleted(deleteTarget.id);
      setPendingDeletions(pendingDeletionCount());
    }
    await ARDatabase.deleteTarget(deleteTarget);
    await onRefreshTargets();
    setDeleteTarget(null);
    showNotice(
      published
        ? 'Stiker dihapus dari perangkat ini. Tekan Publikasikan agar juga terhapus dari HP anak.'
        : 'Stiker QR berhasil dihapus'
    );
  };

  const handleExport = async () => {
    if (targets.length === 0) return;
    setIsBusy(true);
    try {
      const zip = await exportContentPack(targets);
      const date = new Date().toISOString().slice(0, 10);
      const where = await saveFileToDevice(zip, `vinu-veti-konten-${date}.zip`);
      showNotice(`Paket konten disimpan: ${where}`);
    } catch (e) {
      console.error(e);
      showNotice(e instanceof Error ? `Ekspor gagal: ${e.message}` : 'Ekspor gagal');
    } finally {
      setIsBusy(false);
    }
  };

  const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setIsBusy(true);
    try {
      const count = await importContentPack(file);
      await onRefreshTargets();
      showNotice(`${count} stiker berhasil diimpor.`);
    } catch (err) {
      showNotice(err instanceof Error ? `Impor gagal: ${err.message}` : 'Impor gagal');
    } finally {
      setIsBusy(false);
    }
  };

  const modelLabel = (t: ARQRTarget) => {
    if (isEmptySlot(t)) return 'Belum ada model · slot QR siap dicetak';
    const extra = t.assets?.length || 0;
    if (extra > 0) return `${1 + extra} gerakan (sentuh karakter untuk ganti)`;
    return t.customGlbFileName || 'Model .GLB';
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/90 text-white flex flex-col overflow-hidden">
      <div className="pt-10 sm:pt-12 pb-3.5 px-4 sm:px-6 bg-slate-950 border-b border-slate-800 shrink-0 shadow-xl space-y-3">
        <div className="flex items-center justify-between gap-2">
          <button
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 active:scale-95 text-white border border-slate-600 flex items-center gap-1.5 text-xs font-bold shrink-0"
          >
            <X className="w-4 h-4 text-emerald-400" />
            <span>Kembali</span>
          </button>

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={onOpenPrintModal}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-semibold flex items-center gap-1.5 border border-white/10 active:scale-95"
            >
              <Printer className="w-3.5 h-3.5 text-emerald-400" />
              <span>Cetak QR</span>
            </button>
            <button
              onClick={() => setSlotDialog(true)}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-semibold flex items-center gap-1.5 border border-white/10 active:scale-95"
            >
              <QrCode className="w-3.5 h-3.5 text-emerald-400" />
              <span>Slot QR</span>
            </button>
            <button
              onClick={handleStartCreate}
              className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-md"
            >
              <Plus className="w-4 h-4" />
              <span>Tambah Stiker</span>
            </button>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 pt-1 border-t border-slate-800/80">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-7 h-7 shrink-0">
              <img src="./app-icon.png" alt="" className="w-full h-full rounded-lg" />
            </div>
            <h2 className="font-bold text-sm sm:text-base text-white tracking-wide truncate">Kelola Stiker & Model 3D</h2>
          </div>
          <span className="text-xs text-slate-400 shrink-0">
            Total: <strong className="text-white">{targets.length}</strong>
          </span>
        </div>
      </div>

      {saveNotice && (
        <div className="bg-emerald-600/95 text-white px-4 py-2 text-xs font-semibold flex items-center justify-center gap-2 shadow-lg">
          <CheckCircle className="w-4 h-4 shrink-0" />
          {saveNotice}
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-4 sm:p-6 max-w-4xl mx-auto w-full">
        {unpublishedCount > 0 && (
          <div className="mb-4 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200 leading-relaxed">
            <strong>{unpublishedCount} perubahan belum dipublikasikan.</strong> Perangkat lain dan HP anak belum melihatnya.
            Tekan <strong>Publikasikan</strong> (di bawah daftar) setelah selesai mengubah.
          </div>
        )}
        <input
          type="text"
          placeholder="Cari nama stiker atau kode QR..."
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          className="w-full mb-4 bg-slate-900/80 border border-slate-700/80 rounded-xl px-3.5 py-2 text-xs text-white placeholder-slate-400 focus:outline-hidden focus:border-emerald-500"
        />

        {filteredTargets.length === 0 ? (
          <div className="py-14 px-4 text-center border border-dashed border-white/10 rounded-3xl bg-slate-900/40">
            <QrCode className="w-10 h-10 text-emerald-400 mx-auto mb-2 opacity-80" />
            <h4 className="font-bold text-sm text-slate-200 mb-1">Belum Ada Stiker QR</h4>
            <p className="text-xs text-slate-400 max-w-xs mx-auto mb-4 leading-relaxed">
              Buat stiker QR, unggah model 3D .GLB, lalu cetak QR-nya dan tempel di buku.
            </p>
            <button
              onClick={handleStartCreate}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 shadow-md active:scale-95"
            >
              <Plus className="w-4 h-4" />
              Buat Stiker QR Pertama
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {filteredTargets.map((t) => (
              <div key={t.id} className="bg-slate-900/80 border border-slate-800 rounded-2xl p-4 flex flex-col justify-between">
                <div>
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <span className="text-[10px] font-bold text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded-md border border-emerald-500/20">
                      {t.bookPage ? `Hal. ${t.bookPage}` : 'Stiker QR'}
                      {t.source === 'pack' ? ' · Paket' : ''}
                      {CLOUD_PUBLISH_ENABLED && isUnpublished(t, publishedAt) && (
                        <span className="ml-1 text-amber-300">· Belum dipublikasikan</span>
                      )}
                    </span>
                    <span className="font-mono text-xs font-bold text-emerald-300 bg-black/40 px-2 py-0.5 rounded-md border border-white/10">
                      {t.qrCode}
                    </span>
                  </div>
                  <h3 className="font-bold text-sm text-white mb-1">{t.name}</h3>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400 my-2">
                    <span className="flex items-center gap-1 bg-black/30 px-2 py-0.5 rounded-md border border-white/5 max-w-full truncate">
                      <Box className="w-3 h-3 text-emerald-400 shrink-0" />
                      {modelLabel(t)}
                    </span>
                    {VOICE_LANGS.some((l) => voiceOf(t, l)) && (
                      <span className="flex items-center gap-1 text-sky-400 bg-sky-500/10 px-2 py-0.5 rounded-md border border-sky-500/20">
                        <Music className="w-3 h-3" />
                        Suara:
                        {VOICE_LANGS.filter((l) => voiceOf(t, l)).map((l) => (
                          <Flag key={l} lang={l} className="h-3 w-[18px]" title={VOICE_LABELS[l].label} />
                        ))}
                      </span>
                    )}
                    {(t.picture || t.picture2) && (
                      <span className="flex items-center gap-1 text-fuchsia-300 bg-fuchsia-500/10 px-2 py-0.5 rounded-md border border-fuchsia-500/20">
                        <ImageIcon className="w-3 h-3" />
                        {t.picture && t.picture2 ? 'QR + 2 Gambar' : 'QR + Gambar'}
                      </span>
                    )}
                  </div>
                </div>

                <div className="pt-3 mt-1 border-t border-slate-800 flex items-center justify-between gap-2">
                  <button
                    onClick={onTestCamera}
                    className="px-3 py-1.5 rounded-xl bg-emerald-600/30 hover:bg-emerald-600/50 text-emerald-300 text-xs font-semibold flex items-center gap-1.5 border border-emerald-500/30"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    Uji dengan Kamera
                  </button>
                  <div className="flex items-center gap-1">
                    <button onClick={() => handleEdit(t)} className="p-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300" title="Edit">
                      <Edit className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => {
                        setDeletePw('');
                        setDeletePwError(null);
                        setDeleteTarget(t);
                      }}
                      className="p-1.5 rounded-xl bg-slate-800 hover:bg-rose-900/40 text-slate-400 hover:text-rose-400"
                      title="Hapus"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        <CloudPublishCard
          targets={targets}
          onPublished={() => {
            // Publishing first took in other devices' changes: show the current list
            onRefreshTargets();
            setPublishedAt(lastPublishedAt());
            setPendingDeletions(pendingDeletionCount());
          }}
        />

        {/* Offline content pack: backup / content bundled inside the APK */}
        <div className="mt-4 p-4 rounded-2xl bg-slate-900/60 border border-slate-800 space-y-3">
          <div>
            <h4 className="text-xs font-bold text-white">Cadangan & Konten Bawaan APK</h4>
            <p className="text-[11px] text-slate-400 leading-relaxed mt-1">
              Ekspor .zip untuk cadangan, memindahkan stiker ke perangkat admin lain, atau dimasukkan ke
              web-app/public/content agar sudah ada sejak aplikasi pertama diinstal.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              onClick={handleExport}
              disabled={isBusy || targets.length === 0}
              className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 text-xs font-semibold flex items-center gap-1.5 border border-white/10"
            >
              {isBusy ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <PackageOpen className="w-3.5 h-3.5 text-emerald-400" />}
              Ekspor Paket Konten
            </button>
            <label className="cursor-pointer px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold flex items-center gap-1.5 border border-white/10">
              <PackagePlus className="w-3.5 h-3.5 text-emerald-400" />
              Impor Paket Konten
              <input type="file" accept=".zip,application/zip" onChange={handleImport} className="hidden" disabled={isBusy} />
            </label>
          </div>
        </div>
      </div>

      {/* Create / edit form */}
      {editingTarget && (
        <div className="fixed inset-0 z-60 bg-black/80 flex items-center justify-center p-3 sm:p-5 pt-12 sm:pt-6 overflow-y-auto">
          <div className="bg-slate-900 border border-slate-700 rounded-3xl max-w-xl w-full max-h-[88vh] flex flex-col shadow-2xl overflow-hidden text-white">
            <div className="p-4 bg-slate-950 border-b border-slate-800 flex items-center justify-between shrink-0">
              <h3 className="font-extrabold text-sm sm:text-base flex items-center gap-2 text-white">
                <QrCode className="w-4 h-4 text-emerald-400" />
                <span>{isCreatingNew ? 'Tambah Stiker QR & Model 3D' : 'Edit Stiker QR & Model 3D'}</span>
              </h3>
              <button onClick={closeForm} className="p-1.5 rounded-full text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>

            {formError && (
              <div className="bg-rose-600/90 text-white px-4 py-2 text-xs font-semibold flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                {formError}
              </div>
            )}

            <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
              <GlbViewerPreview target={editingTarget} customBlobData={pendingMain?.data ?? null} />

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="text-[11px] text-slate-400 block mb-1">Nama / Label Stiker</label>
                  <input
                    type="text"
                    value={editingTarget.name}
                    onChange={(e) => setEditingTarget({ ...editingTarget, name: e.target.value })}
                    placeholder="Contoh: Halaman 1 - Vinu Bernyanyi"
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-1.5 text-xs text-white"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-slate-400 block mb-1">Halaman Buku</label>
                  <input
                    type="number"
                    min={1}
                    value={editingTarget.bookPage ?? ''}
                    onChange={(e) =>
                      setEditingTarget({ ...editingTarget, bookPage: e.target.value ? parseInt(e.target.value, 10) : undefined })
                    }
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-1.5 text-xs text-white"
                  />
                </div>
                <div className="sm:col-span-3">
                  <label className="text-[11px] text-slate-400 block mb-1">Kode Teks QR (dicetak pada stiker) *</label>
                  <input
                    type="text"
                    value={editingTarget.qrCode}
                    onChange={(e) => setEditingTarget({ ...editingTarget, qrCode: e.target.value })}
                    placeholder="Contoh: VV-01"
                    className="w-full font-mono bg-slate-950 border border-slate-700 rounded-xl px-3 py-1.5 text-xs font-bold text-emerald-400"
                  />
                  <p className="text-[10px] text-slate-500 mt-1">Jika kode diubah, cetak ulang stiker QR-nya.</p>
                </div>
              </div>

              <div className="p-3.5 bg-slate-950/80 rounded-2xl border border-slate-800 space-y-3">
                <span className="text-xs font-bold text-emerald-400 flex items-center gap-1.5">
                  <Box className="w-3.5 h-3.5" />
                  Karakter & Animasi (.GLB)
                </span>
                <p className="text-[10px] text-slate-400 -mt-1 leading-relaxed">
                  Gerakan 1 = file utama. Tambahkan file .GLB lain dari karakter yang sama dengan gerakan berbeda:
                  di kamera AR, anak cukup <strong className="text-emerald-300">menyentuh karakternya</strong> untuk
                  berganti ke gerakan berikutnya (tanpa tombol, QR tetap sama).
                </p>
                <label className="flex items-center gap-2 text-[10px] text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoCompress}
                    onChange={(e) => {
                      setAutoCompress(e.target.checked);
                      try {
                        localStorage.setItem('vv_auto_compress', e.target.checked ? 'on' : 'off');
                      } catch {
                        // ignore
                      }
                    }}
                    className="accent-emerald-500 rounded"
                  />
                  Kompres otomatis file di atas 5 MB (disarankan: lebih ringan untuk HP anak, lolos batas 50 MB)
                </label>
                {autoCompress && (
                  <label className="flex items-center gap-2 text-[10px] text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={lightenScenery}
                      onChange={(e) => {
                        setLightenScenery(e.target.checked);
                        try {
                          localStorage.setItem('vv_lighten_scenery', e.target.checked ? 'on' : 'off');
                        } catch {
                          // ignore
                        }
                      }}
                      className="accent-emerald-500 rounded"
                    />
                    Ringankan lingkungan diorama besar (±25% segitiga lebih sedikit; karakter tetap utuh, detail kecil
                    lingkungan bisa sedikit lebih halus dari dekat)
                  </label>
                )}
                {compressing && (
                  <div className="flex items-center gap-2 rounded-xl bg-emerald-600/20 px-3 py-2 text-[11px] font-semibold text-emerald-200">
                    <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
                    {compressing}
                    {compressSeconds > 0 && <span className="ml-auto text-emerald-300/70">{compressSeconds} dtk</span>}
                  </div>
                )}

                <div className="border border-dashed border-emerald-500/40 rounded-xl p-3 bg-emerald-500/5 text-center">
                  <Upload className="w-5 h-5 text-emerald-400 mx-auto mb-1.5" />
                  <label className="cursor-pointer">
                    <span className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-semibold inline-block shadow-md">
                      Pilih File .GLB Gerakan 1 (Utama)
                    </span>
                    <input type="file" accept={GLB_ACCEPT} onChange={handleGlbUpload} className="hidden" />
                  </label>
                  <p className="text-[10px] text-slate-400 mt-1.5">
                    {editingTarget.customGlbFileName ? (
                      <span className="text-emerald-300 font-semibold">
                        {editingTarget.customGlbFileName}
                        {pendingMain ? ` (${(pendingMain.data.byteLength / 1048576).toFixed(1)} MB, belum disimpan)` : ''}
                      </span>
                    ) : (
                      'Animasi di dalam file .GLB akan otomatis diputar'
                    )}
                  </p>

                  <div className="mt-3 pt-2.5 border-t border-slate-800 text-left">
                    <span className="text-[10px] text-slate-400 font-medium block mb-1">
                      Atau tautan online .GLB (diunduh sekali, lalu bisa dibuka offline):
                    </span>
                    <input
                      type="url"
                      placeholder="https://.../model.glb"
                      value={editingTarget.customGlbUrl || ''}
                      onChange={(e) => setEditingTarget({ ...editingTarget, customGlbUrl: e.target.value })}
                      className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono placeholder-slate-500 focus:outline-hidden focus:border-emerald-500"
                    />
                  </div>
                </div>

                <div className="pt-2 border-t border-slate-800">
                  <div className="flex items-center justify-between mb-2 gap-2">
                    <span className="text-[11px] font-semibold text-slate-300 flex items-center gap-1.5">
                      <Layers className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      Gerakan berikutnya (urutan saat karakter disentuh)
                    </span>
                    <label className="cursor-pointer px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-emerald-300 text-[10px] rounded-lg font-medium border border-white/10 flex items-center gap-1 shrink-0">
                      <Plus className="w-3 h-3" />
                      Tambah Gerakan
                      <input type="file" accept={GLB_ACCEPT} onChange={handleAddExtraGlb} className="hidden" />
                    </label>
                  </div>
                  {editingTarget.assets && editingTarget.assets.length > 0 ? (
                    <div className="space-y-1.5">
                      {editingTarget.assets.map((asset, i) => (
                        <div key={asset.id} className="flex items-center justify-between gap-2 bg-slate-900 px-3 py-1.5 rounded-xl border border-slate-800 text-xs">
                          <div className="min-w-0 flex-1">
                            <span className="block truncate text-slate-300">
                              Gerakan {i + 2}: <strong>{asset.fileName}</strong>
                            </span>
                            <label className="flex items-center gap-2 text-[10px] text-slate-400">
                              <span className="shrink-0">Ukuran {(asset.scale ?? editingTarget.modelScale).toFixed(1)}x</span>
                              <input
                                type="range"
                                min="0.3"
                                max="3"
                                step="0.1"
                                value={asset.scale ?? editingTarget.modelScale}
                                onChange={(e) => handleExtraAssetScale(asset.id, parseFloat(e.target.value))}
                                className="w-full accent-emerald-500"
                              />
                            </label>
                            <div className="mt-1 space-y-1">
                              <span className="block text-[10px] font-semibold text-sky-300">
                                Suara Gerakan {i + 2} (opsional, diputar saat anak menyentuh ke gerakan ini)
                              </span>
                              {renderOwnerVoices(asset.id)}
                            </div>
                          </div>
                          <div className="flex items-center shrink-0">
                            <button
                              type="button"
                              disabled={i === 0}
                              onClick={() => handleMoveExtraAsset(i, -1)}
                              className="text-slate-400 hover:text-emerald-300 disabled:opacity-30 p-1"
                              title="Naikkan urutan"
                            >
                              <ChevronUp className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={i === editingTarget.assets!.length - 1}
                              onClick={() => handleMoveExtraAsset(i, 1)}
                              className="text-slate-400 hover:text-emerald-300 disabled:opacity-30 p-1"
                              title="Turunkan urutan"
                            >
                              <ChevronDown className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => askDeletePassword(`Hapus Gerakan ${i + 2} (${asset.fileName})?`, () => handleRemoveExtraAsset(asset.id))}
                              className="text-slate-400 hover:text-rose-400 p-1"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-[10px] text-slate-500 italic">Opsional. Belum ada gerakan tambahan.</p>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-3 pt-2 border-t border-slate-800 text-[10px] text-slate-400">
                  <div>
                    <span>Ukuran Gerakan 1 di atas QR ({editingTarget.modelScale.toFixed(1)}x)</span>
                    <input
                      type="range"
                      min="0.3"
                      max="3"
                      step="0.1"
                      value={editingTarget.modelScale}
                      onChange={(e) => setEditingTarget({ ...editingTarget, modelScale: parseFloat(e.target.value) })}
                      className="w-full accent-emerald-500 mt-1"
                    />
                  </div>
                  <div>
                    <span>Ketinggian di atas QR ({editingTarget.elevationOffset.toFixed(2)})</span>
                    <input
                      type="range"
                      min="-0.5"
                      max="1"
                      step="0.05"
                      value={editingTarget.elevationOffset}
                      onChange={(e) => setEditingTarget({ ...editingTarget, elevationOffset: parseFloat(e.target.value) })}
                      className="w-full accent-emerald-500 mt-1"
                    />
                  </div>
                </div>
              </div>

              <div className="p-3.5 bg-slate-950/80 rounded-2xl border border-slate-800 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-sky-400 flex items-center gap-1.5">
                    <Music className="w-3.5 h-3.5" />
                    Suara Narasi 3 Bahasa (opsional)
                  </span>
                  <label className="flex items-center gap-1.5 text-[10px] text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={editingTarget.autoPlayAudio ?? true}
                      onChange={(e) => setEditingTarget({ ...editingTarget, autoPlayAudio: e.target.checked })}
                      className="accent-sky-500 rounded"
                    />
                    Putar saat karakter muncul
                  </label>
                </div>

                <p className="text-[10px] text-slate-400 leading-relaxed">
                  Satu suara per bahasa. Anak mendengar suara sesuai bahasa yang dipilih di aplikasi, saat karakter
                  muncul di layar AR.
                </p>
                {VOICE_LANGS.map((lang) => {
                  const voice = editingTarget.voices?.[lang];
                  return (
                    <div key={lang} className="flex items-center justify-between gap-2 p-2 bg-slate-900 rounded-xl border border-slate-800">
                      <div className="flex items-center gap-2 overflow-hidden text-xs min-w-0">
                        <Flag lang={lang} className="h-4 w-6" title={VOICE_LABELS[lang].label} />
                        <label className="cursor-pointer px-2.5 py-1 bg-sky-600 hover:bg-sky-500 text-white rounded-lg text-[11px] font-semibold shrink-0">
                          {voice ? 'Ganti' : 'Pilih'}
                          <input type="file" accept="audio/*,.mp3,.wav,.ogg,.m4a" onChange={(e) => handleVoiceUpload(lang, e)} className="hidden" />
                        </label>
                        <span className="text-[11px] text-slate-300 truncate">
                          {voice ? voice.name : `Belum ada suara ${VOICE_LABELS[lang].label}`}
                          {pendingVoices[lang] ? ' (belum disimpan)' : ''}
                        </span>
                      </div>
                      {voice && (
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleVoicePreview(lang)}
                            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-sky-400 flex items-center gap-1 text-[10px]"
                          >
                            {playingVoice === lang ? <Square className="w-3 h-3 fill-sky-400" /> : <Play className="w-3 h-3 fill-sky-400" />}
                            {playingVoice === lang ? 'Stop' : 'Tes'}
                          </button>
                          <button
                            type="button"
                            onClick={() => askDeletePassword(`Hapus suara ${lang.toUpperCase()}?`, () => handleVoiceRemove(lang))}
                            className="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-900/40 text-slate-400 hover:text-rose-400"
                            title="Hapus suara"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}

                <div className="pt-2 border-t border-slate-800 space-y-1.5">
                  <span className="text-[11px] font-bold text-sky-300">Suara ke-2 Gerakan 1 (opsional)</span>
                  <p className="text-[10px] text-slate-400 leading-relaxed">
                    Bergantian dengan suara di atas: muncul pertama suara 1, lalu setiap kali anak menyentuh karakter dan
                    Gerakan 1 tampil lagi, berganti suara 2, suara 1, dan seterusnya.
                  </p>
                  {renderOwnerVoices(secondVoiceOwner(editingTarget.id))}
                </div>
              </div>

              <div className="p-3.5 bg-slate-950/80 rounded-2xl border border-slate-800 space-y-2">
                <span className="text-xs font-bold text-fuchsia-300 flex items-center gap-1.5">
                  <ImageIcon className="w-3.5 h-3.5" />
                  Gambar Pemicu (opsional)
                </span>
                <p className="text-[10px] text-slate-400 leading-relaxed">
                  Selain QR <b className="text-slate-200">{editingTarget.qrCode || '-'}</b>, model juga muncul saat kamera diarahkan
                  ke gambar ini (misalnya halaman buku atau ilustrasinya). QR tetap berfungsi. Unggah gambar persis seperti yang
                  dicetak; gambar yang ramai detail &amp; kontras paling mudah dikenali. Punya dua versi buku dengan desain
                  berbeda? Isi juga Desain 2: kedua gambar sama-sama memunculkan model ini.
                </p>
                {PICTURE_SLOTS.map((slot) => {
                  const pic = pictureOf(editingTarget, slot);
                  const preview = picturePreviews[slot];
                  const quality = pictureQualities[slot];
                  return (
                    <div key={slot} className="flex items-center gap-3">
                      {preview ? (
                        <img src={preview} alt={`Gambar pemicu ${slot}`} className="w-20 h-20 object-contain rounded-xl bg-black/40 border border-white/10 shrink-0" />
                      ) : (
                        <div className="w-20 h-20 rounded-xl bg-black/40 border border-dashed border-white/15 flex items-center justify-center text-slate-600 shrink-0">
                          <ImageIcon className="w-6 h-6" />
                        </div>
                      )}
                      <div className="min-w-0 space-y-1.5">
                        <p className="text-[10px] font-bold text-fuchsia-200">{slot === 1 ? 'Desain 1' : 'Desain 2 (versi buku lain, opsional)'}</p>
                        <div className="flex items-center gap-1.5">
                          <label className="cursor-pointer px-2.5 py-1 bg-fuchsia-600 hover:bg-fuchsia-500 text-white rounded-lg text-[11px] font-semibold">
                            {pic ? 'Ganti Gambar' : 'Pilih Gambar'}
                            <input
                              type="file"
                              accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
                              onChange={(e) => handlePictureUpload(slot, e)}
                              className="hidden"
                            />
                          </label>
                          {pic && (
                            <button
                              type="button"
                              onClick={() => askDeletePassword(`Hapus gambar pemicu desain ${slot}?`, () => handlePictureRemove(slot))}
                              className="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-900/40 text-slate-400 hover:text-rose-400"
                              title="Hapus gambar"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-300 truncate">
                          {pic ? pic.name : slot === 1 ? 'Belum ada gambar (hanya QR)' : 'Belum ada desain kedua'}
                          {pendingPictures[slot] ? ' (belum disimpan)' : ''}
                        </p>
                        {quality && (
                          <p
                            className={`text-[10px] font-semibold ${
                              quality === 'good' ? 'text-emerald-400' : quality === 'fair' ? 'text-amber-300' : 'text-rose-400'
                            }`}
                          >
                            {quality === 'good'
                              ? 'Mudah dikenali kamera ✓'
                              : quality === 'fair'
                                ? 'Cukup dikenali. Gambar dengan lebih banyak detail lebih cepat terdeteksi.'
                                : 'Sulit dikenali: gambar terlalu polos. Pakai gambar dengan lebih banyak detail/kontras.'}
                          </p>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="p-3.5 border-t border-slate-800 bg-slate-950 flex items-center justify-between shrink-0">
              <button type="button" onClick={closeForm} className="px-3.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-white rounded-xl text-xs font-semibold">
                Batal
              </button>
              <button
                type="button"
                onClick={handleSave}
                disabled={isBusy || !!compressing}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 shadow-md active:scale-95"
              >
                {isBusy ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                <span>Simpan Stiker QR</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {slotDialog && (
        <div className="fixed inset-0 z-70 bg-black/80 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl p-5 max-w-sm w-full shadow-2xl">
            <h4 className="font-bold text-sm text-white mb-2 flex items-center gap-2">
              <QrCode className="w-4 h-4 text-emerald-400" />
              Buat Slot QR
            </h4>
            <p className="text-xs text-slate-400 mb-3 leading-relaxed">
              Membuat stiker kosong dengan kode QR tetap, untuk dicetak di buku sekarang. Model 3D dan suaranya diunggah
              nanti (edit stikernya): kode QR tidak berubah, jadi cetakan tetap berlaku.
            </p>
            <label className="block text-xs text-slate-300 mb-1">Jumlah slot</label>
            <input
              type="number"
              min={1}
              max={MAX_SLOTS}
              value={slotCount}
              onChange={(e) => setSlotCount(parseInt(e.target.value, 10) || 1)}
              className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm text-white focus:outline-hidden focus:border-emerald-500"
            />
            {(() => {
              const n = nextQrNumbers(Math.max(1, Math.min(MAX_SLOTS, Math.round(slotCount) || 1)));
              return (
                <p className="text-[11px] text-emerald-300 mt-2">
                  Kode: <span className="font-mono font-bold">{qrCodeFor(n[0])}</span>
                  {n.length > 1 && (
                    <>
                      {' '}s/d <span className="font-mono font-bold">{qrCodeFor(n[n.length - 1])}</span>
                    </>
                  )}{' '}
                  (halaman {n[0]}
                  {n.length > 1 ? `–${n[n.length - 1]}` : ''})
                </p>
              );
            })()}
            <div className="flex justify-end gap-3 mt-4">
              <button onClick={() => setSlotDialog(false)} className="px-4 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-semibold">
                Batal
              </button>
              <button
                onClick={handleCreateSlots}
                disabled={isBusy}
                className="px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold"
              >
                Buat Slot
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteTarget && (
        <div className="fixed inset-0 z-70 bg-black/80 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl p-5 max-w-sm w-full shadow-2xl text-center">
            <h4 className="font-bold text-sm text-white mb-2">Hapus "{deleteTarget.name}"?</h4>
            <p className="text-xs text-slate-400 mb-3">File model 3D dan audio stiker ini akan dihapus dari perangkat.</p>
            <DeletePasswordField value={deletePw} error={deletePwError} onChange={setDeletePw} onEnter={confirmDelete} />
            <div className="flex justify-center gap-3">
              <button onClick={() => setDeleteTarget(null)} className="px-4 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-semibold">
                Batal
              </button>
              <button onClick={confirmDelete} className="px-4 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold">
                Ya, Hapus
              </button>
            </div>
          </div>
        </div>
      )}

      {pwPrompt && (
        <div className="fixed inset-0 z-70 bg-black/80 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl p-5 max-w-sm w-full shadow-2xl text-center">
            <h4 className="font-bold text-sm text-white mb-3">{pwPrompt.title}</h4>
            <DeletePasswordField value={deletePw} error={deletePwError} onChange={setDeletePw} onEnter={confirmPwPrompt} />
            <div className="flex justify-center gap-3">
              <button onClick={() => setPwPrompt(null)} className="px-4 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-semibold">
                Batal
              </button>
              <button onClick={confirmPwPrompt} className="px-4 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold">
                Hapus
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
