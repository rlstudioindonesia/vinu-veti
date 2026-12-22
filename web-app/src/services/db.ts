import { ARQRTarget, VOICE_LANGS, VoiceFile, VoiceLang } from '../types/arBook';
import { sniffAudioType } from '../utils/audioType';

const DB_NAME = 'ar_qr_stickers_v1';
const DB_VERSION = 1;
const STORE_TARGETS = 'targets';
const STORE_ASSETS = 'assets'; // GLB models & audio files

type FileData = Blob | ArrayBuffer;

interface AndroidBridge {
  saveModelBase64?: (id: string, b64: string) => string;
  beginNativeFile?: (kind: string, id: string) => boolean;
  appendNativeFile?: (b64: string) => boolean;
  finishNativeFile?: () => string;
  cancelNativeFile?: () => void;
  saveAudioBase64?: (id: string, b64: string) => string;
  getModelUrl?: (id: string) => string;
  getAudioUrl?: (id: string) => string;
  deleteTargetFiles?: (id: string) => void;
}

export function getAndroidBridge(): AndroidBridge | undefined {
  return typeof window !== 'undefined'
    ? (window as unknown as { AndroidBridge?: AndroidBridge }).AndroidBridge
    : undefined;
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize) as unknown as number[]);
  }
  return window.btoa(binary);
}

// Native copies are a backup in app-private storage in case the WebView evicts IndexedDB data, so a
// file that was downloaded once keeps working offline. Older app builds without the chunked bridge
// only take files up to NATIVE_COPY_LIMIT in one call.
const NATIVE_COPY_LIMIT = 15 * 1024 * 1024;
// Multiple of 3, so the base64 pieces concatenate cleanly
const NATIVE_CHUNK = 768 * 1024;

async function writeNativeCopy(kind: 'model' | 'audio', id: string, data: FileData) {
  const bridge = getAndroidBridge();
  if (!bridge) return;
  try {
    const buffer = data instanceof Blob ? await data.arrayBuffer() : data;
    if (bridge.beginNativeFile && bridge.appendNativeFile && bridge.finishNativeFile) {
      if (!bridge.beginNativeFile(kind, id)) return;
      for (let i = 0; i < buffer.byteLength; i += NATIVE_CHUNK) {
        if (!bridge.appendNativeFile(arrayBufferToBase64(buffer.slice(i, i + NATIVE_CHUNK)))) {
          bridge.cancelNativeFile?.();
          return;
        }
        // Let the camera / AR view run between pieces
        await new Promise((r) => window.setTimeout(r, 0));
      }
      bridge.finishNativeFile();
      return;
    }
    const save = kind === 'model' ? bridge.saveModelBase64 : bridge.saveAudioBase64;
    if (save && buffer.byteLength < NATIVE_COPY_LIMIT) save.call(bridge, id, arrayBufferToBase64(buffer));
  } catch (err) {
    console.warn('Native storage note:', err);
  }
}

// Native copies are written one after the other (the bridge writes one file at a time); deletes wait
// for pending writes, so a deleted file can never come back
let nativeQueue: Promise<void> = Promise.resolve();

function saveNativeCopy(kind: 'model' | 'audio', id: string, data: FileData): Promise<void> {
  const job = nativeQueue.then(() => writeNativeCopy(kind, id, data));
  nativeQueue = job.catch(() => undefined);
  return nativeQueue;
}

let dbInstance: IDBDatabase | null = null;
let dbInitPromise: Promise<IDBDatabase> | null = null;

function getDB(): Promise<IDBDatabase> {
  if (dbInstance) return Promise.resolve(dbInstance);
  if (dbInitPromise) return dbInitPromise;

  dbInitPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_TARGETS)) {
        const targetStore = db.createObjectStore(STORE_TARGETS, { keyPath: 'id' });
        targetStore.createIndex('qrCode', 'qrCode', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_ASSETS)) {
        db.createObjectStore(STORE_ASSETS, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => {
      dbInstance = request.result;
      dbInstance.onclose = dbInstance.onversionchange = () => {
        dbInstance?.close();
        dbInstance = null;
        dbInitPromise = null;
      };
      resolve(dbInstance);
    };
    request.onerror = () => {
      dbInitPromise = null;
      reject(request.error || new Error('Gagal mengakses penyimpanan lokal'));
    };
  });
  return dbInitPromise;
}

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Small companion row with only the SHA-256 of a stored file: checking whether a file is up to date
// must not read the whole (possibly 50 MB) file into memory
function shaKey(key: string): string {
  return `${key}#sha`;
}

/**
 * In-memory index of the stored files: storage key → SHA-256 ('' = stored without one, null = not
 * known yet: stored by an older version, its file row is read once). A key that is missing means the
 * file is not stored. Read from the database once, in a single pass over the keys (no file is
 * touched), then kept up to date by every write and delete here: content checks at start-up (dozens
 * of files per sticker) then answer from memory instead of one database transaction per file.
 */
let shaIndex: Map<string, string | null> | null = null;
let shaIndexLoading: Promise<Map<string, string | null>> | null = null;
// Bumped by every write/delete: an index read while files changed is read again
let shaIndexVersion = 0;

function readShaIndex(db: IDBDatabase): Promise<Map<string, string | null>> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_ASSETS], 'readonly');
    const store = tx.objectStore(STORE_ASSETS);
    const index = new Map<string, string | null>();
    const shas = new Map<string, string>();
    const keysReq = store.getAllKeys();
    keysReq.onsuccess = () => {
      const keys = keysReq.result as string[];
      for (const k of keys) {
        if (!k.endsWith('#sha')) {
          index.set(k, null);
          continue;
        }
        // Requested inside the same transaction (in this callback, while it is still active)
        const r = store.get(k);
        r.onsuccess = () => r.result?.sha && shas.set(k.slice(0, -4), r.result.sha);
      }
    };
    tx.oncomplete = () => {
      for (const [k, sha] of shas) if (index.has(k)) index.set(k, sha);
      resolve(index);
    };
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

async function getShaIndex(): Promise<Map<string, string | null>> {
  if (shaIndex) return shaIndex;
  if (!shaIndexLoading) {
    shaIndexLoading = (async () => {
      const db = await getDB();
      for (;;) {
        const version = shaIndexVersion;
        const index = await readShaIndex(db);
        if (version === shaIndexVersion) return index;
      }
    })();
    shaIndexLoading.then(
      (index) => (shaIndex = index),
      () => undefined
    ).finally(() => (shaIndexLoading = null));
  }
  return shaIndexLoading;
}

function noteStored(key: string, sha: string | undefined) {
  shaIndexVersion++;
  shaIndex?.set(key, sha || '');
}

function noteDeleted(key: string) {
  shaIndexVersion++;
  shaIndex?.delete(key);
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/**
 * Files are stored as Blobs: the browser keeps them as files on disk and reads the bytes only when
 * they are used, so looking up a stored 12 MB model does not copy all of it into memory. (Files
 * stored by older versions as ArrayBuffers are still read as they are.)
 */
function asBlob(data: FileData, type: 'glb' | 'audio'): Blob {
  if (data instanceof Blob && data.type) return data;
  if (type === 'glb') return new Blob([data], { type: 'model/gltf-binary' });
  return data instanceof Blob ? data : new Blob([data], { type: sniffAudioType(new Uint8Array(data, 0, Math.min(12, data.byteLength))) });
}

async function putAsset(key: string, data: FileData, name: string, type: 'glb' | 'audio', sha?: string) {
  const blob = asBlob(data, type);
  const db = await getDB();
  const tx = db.transaction([STORE_ASSETS], 'readwrite');
  const store = tx.objectStore(STORE_ASSETS);
  store.put({ id: key, data: blob, name, type, sha, createdAt: Date.now() });
  if (sha) store.put({ id: shaKey(key), sha });
  else store.delete(shaKey(key));
  try {
    await txDone(tx);
  } finally {
    // Also after a failed write: the index is read again from the database
    if (tx.error) dropShaIndex();
    else noteStored(key, sha);
  }
}

function dropShaIndex() {
  shaIndexVersion++;
  shaIndex = null;
}

// Another tab (e.g. the admin panel open twice on a laptop) may have changed files meanwhile
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && dropShaIndex());
}

/** Deletes stored files and their SHA rows. */
function deleteKeys(store: IDBObjectStore, keys: string[]) {
  keys.forEach((k) => {
    store.delete(k);
    store.delete(shaKey(k));
    noteDeleted(k);
  });
}

/** SHA-256 recorded when a file was mirrored from the online content (used to skip unchanged files). */
async function getAssetSha(key: string): Promise<string | null> {
  try {
    const index = await getShaIndex();
    if (!index.has(key)) return null; // not stored
    const known = index.get(key);
    if (known !== null && known !== undefined) return known || null;
    // Files stored by older versions have no SHA row yet: read the file row once and add it
    const db = await getDB();
    const row = await requestToPromise(db.transaction([STORE_ASSETS], 'readonly').objectStore(STORE_ASSETS).get(key));
    if (row?.sha) db.transaction([STORE_ASSETS], 'readwrite').objectStore(STORE_ASSETS).put({ id: shaKey(key), sha: row.sha });
    if (index === shaIndex && index.get(key) === null) {
      if (row) index.set(key, row.sha || '');
      else index.delete(key);
    }
    return row?.sha || null;
  } catch {
    return null;
  }
}

async function getAsset(key: string): Promise<FileData | null> {
  try {
    // Known not to be stored (e.g. a file still served from online / the APK): no database read
    if (shaIndex && !shaIndex.has(key)) return null;
    const db = await getDB();
    const tx = db.transaction([STORE_ASSETS], 'readonly');
    const row = await requestToPromise(tx.objectStore(STORE_ASSETS).get(key));
    return row ? row.data : null;
  } catch {
    return null;
  }
}

/** Storage key of a voice file. Indonesian keeps the original key for backwards compatibility. */
export function audioKey(id: string, lang: VoiceLang = 'id'): string {
  return lang === 'id' ? `${id}_audio` : `${id}_audio_${lang}`;
}

/** A sticker can have two picture designs (e.g. two editions of the book); either one shows the model. */
export type PictureSlot = 1 | 2;
export const PICTURE_SLOTS: PictureSlot[] = [1, 2];

/** Storage key of a sticker's picture (picture tracking). Stored like a model file. */
export function pictureKey(id: string, slot: PictureSlot = 1): string {
  return slot === 1 ? `${id}_picture` : `${id}_picture2`;
}

export function pictureOf(target: ARQRTarget, slot: PictureSlot): VoiceFile | undefined {
  return slot === 1 ? target.picture : target.picture2;
}

/** File id used for the native (app-private) copy of a voice. */
export function nativeAudioId(id: string, lang: VoiceLang): string {
  return lang === 'id' ? id : `${id}_${lang}`;
}

/**
 * Voices are stored per "owner": the sticker id (main voice), secondVoiceOwner(id) (the main
 * animation's 2nd voice) and each extra animation's asset id (its own voice). Storage keys are
 * audioKey(owner, lang), exactly like the main voice always was, so existing voices stay untouched.
 */
export function secondVoiceOwner(targetId: string): string {
  return `${targetId}_v2`;
}

/** Every voice owner of a sticker (main, 2nd voice, extra animations). */
export function voiceOwners(target: ARQRTarget): string[] {
  return [target.id, secondVoiceOwner(target.id), ...(target.assets || []).map((a) => a.id)];
}

/** The voices of one owner (see voiceOwners). */
export function voicesOfOwner(target: ARQRTarget, owner: string): Partial<Record<VoiceLang, VoiceFile>> | undefined {
  if (owner === target.id) return target.voices;
  if (owner === secondVoiceOwner(target.id)) return target.voices2;
  return target.assets?.find((a) => a.id === owner)?.voices;
}

/** One owner's voice in a language (the main voice includes the legacy single voice). */
export function ownerVoiceOf(target: ARQRTarget, owner: string, lang: VoiceLang): VoiceFile | null {
  if (owner === target.id) return voiceOf(target, lang);
  return voicesOfOwner(target, owner)?.[lang] || null;
}

/** The sticker's voice for a language (legacy single voice = Indonesian). */
export function voiceOf(target: ARQRTarget, lang: VoiceLang): VoiceFile | null {
  const v = target.voices?.[lang];
  if (v) return v;
  if (lang === 'id' && target.hasCustomAudio) return { name: target.customAudioName || 'audio', url: target.audioUrl };
  return null;
}

export const ARDatabase = {
  async init(): Promise<void> {
    await getDB();
  },

  async getAllTargets(): Promise<ARQRTarget[]> {
    try {
      const db = await getDB();
      const tx = db.transaction([STORE_TARGETS], 'readonly');
      const all: ARQRTarget[] = (await requestToPromise(tx.objectStore(STORE_TARGETS).getAll())) || [];
      return all.sort((a, b) => (a.bookPage ?? 9999) - (b.bookPage ?? 9999) || a.createdAt - b.createdAt);
    } catch {
      return [];
    }
  },

  async getTargetById(id: string): Promise<ARQRTarget | null> {
    const db = await getDB();
    const tx = db.transaction([STORE_TARGETS], 'readonly');
    return (await requestToPromise(tx.objectStore(STORE_TARGETS).get(id))) || null;
  },

  /** Saves target metadata. `keepTimestamp` preserves updatedAt (used when installing content packs). */
  async saveTarget(target: ARQRTarget, keepTimestamp = false): Promise<void> {
    const db = await getDB();
    const tx = db.transaction([STORE_TARGETS], 'readwrite');
    await requestToPromise(
      tx.objectStore(STORE_TARGETS).put(keepTimestamp ? target : { ...target, updatedAt: Date.now() })
    );
  },

  async deleteTarget(target: ARQRTarget): Promise<void> {
    const ids = [target.id, pictureKey(target.id), pictureKey(target.id, 2), ...(target.assets || []).map((a) => a.id)];
    // Every voice: main, 2nd voice, extra animations' own voices, all languages
    const owners = voiceOwners(target);
    await nativeQueue;
    try {
      [...ids, ...owners.flatMap((o) => VOICE_LANGS.map((l) => nativeAudioId(o, l)))].forEach((id) => getAndroidBridge()?.deleteTargetFiles?.(id));
    } catch {
      // ignore
    }
    const db = await getDB();
    await new Promise<void>((resolve) => {
      const tx = db.transaction([STORE_TARGETS, STORE_ASSETS], 'readwrite');
      tx.objectStore(STORE_TARGETS).delete(target.id);
      deleteKeys(tx.objectStore(STORE_ASSETS), [...ids, ...owners.flatMap((o) => VOICE_LANGS.map((l) => audioKey(o, l)))]);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  },

  /** Removes locally stored files (so a newer bundled/online copy is used instead). */
  async deleteStoredFiles(ids: string[]): Promise<void> {
    await nativeQueue;
    try {
      // (an extra animation's id also owns its voices: their English / Filipino copies go too)
      ids.forEach((id) => VOICE_LANGS.forEach((l) => getAndroidBridge()?.deleteTargetFiles?.(nativeAudioId(id, l))));
    } catch {
      // ignore
    }
    const db = await getDB();
    await new Promise<void>((resolve) => {
      const tx = db.transaction([STORE_ASSETS], 'readwrite');
      ids.forEach((id) => deleteKeys(tx.objectStore(STORE_ASSETS), [id, ...VOICE_LANGS.map((l) => audioKey(id, l))]));
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  },

  /** Deletes exact stored file keys (`<id>` for models, `audioKey()` for voices), including native copies. */
  async deleteAssetKeys(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    await nativeQueue;
    try {
      new Set(keys.map((k) => k.replace(/_audio$/, '').replace(/_audio_(en|tl)$/, '_$1'))).forEach((id) =>
        getAndroidBridge()?.deleteTargetFiles?.(id)
      );
    } catch {
      // ignore
    }
    const db = await getDB();
    await new Promise<void>((resolve) => {
      const tx = db.transaction([STORE_ASSETS], 'readwrite');
      deleteKeys(tx.objectStore(STORE_ASSETS), keys);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  },

  /** `waitForBackup: false` returns once the file is in IndexedDB; the native backup follows. */
  async saveAssetBlob(id: string, fileData: FileData, fileName: string, sha?: string, waitForBackup = true): Promise<void> {
    await putAsset(id, fileData, fileName, 'glb', sha);
    const backup = saveNativeCopy('model', id, fileData);
    if (waitForBackup) await backup;
  },

  getAssetBlob(id: string): Promise<FileData | null> {
    return getAsset(id);
  },

  getAssetSha(id: string): Promise<string | null> {
    return getAssetSha(id);
  },

  getAudioSha(id: string, lang: VoiceLang = 'id'): Promise<string | null> {
    return getAssetSha(audioKey(id, lang));
  },

  async saveAudioBlob(id: string, fileData: FileData, fileName: string, sha?: string, lang: VoiceLang = 'id', waitForBackup = true): Promise<void> {
    await putAsset(audioKey(id, lang), fileData, fileName, 'audio', sha);
    const backup = saveNativeCopy('audio', nativeAudioId(id, lang), fileData);
    if (waitForBackup) await backup;
  },

  /** Native (app-private) backup copy of a model, when IndexedDB lost it. */
  nativeModelUrl(id: string): string | null {
    return getAndroidBridge()?.getModelUrl?.(id) || null;
  },

  nativeAudioUrl(id: string, lang: VoiceLang = 'id'): string | null {
    return getAndroidBridge()?.getAudioUrl?.(nativeAudioId(id, lang)) || null;
  },

  getAudioBlob(id: string, lang: VoiceLang = 'id'): Promise<FileData | null> {
    return getAsset(audioKey(id, lang));
  },
};

/** All models attached to a QR: the main model first, then the extra assets. */
export function getModelEntries(target: ARQRTarget): Array<{ id: string; url?: string }> {
  return [
    { id: target.id, url: target.customGlbUrl },
    ...(target.assets || []).map((a) => ({ id: a.id, url: a.url })),
  ];
}

/** Finds the best available source for a model: local copy first, then bundled/online URL. */
export async function resolveModelSource(
  target: ARQRTarget,
  index: number
): Promise<FileData | string | null> {
  const entries = getModelEntries(target);
  const entry = entries[index] || entries[0];
  const stored = await ARDatabase.getAssetBlob(entry.id);
  if (stored) return stored;
  const nativeUrl = getAndroidBridge()?.getModelUrl?.(entry.id);
  if (nativeUrl) return nativeUrl;
  return entry.url || null;
}

/** Best available source of the sticker's picture (picture tracking), null when it has none. */
export async function resolvePictureSource(target: ARQRTarget, slot: PictureSlot = 1): Promise<FileData | string | null> {
  const pic = pictureOf(target, slot);
  if (!pic) return null;
  const key = pictureKey(target.id, slot);
  const stored = await ARDatabase.getAssetBlob(key);
  if (stored) return stored;
  const nativeUrl = getAndroidBridge()?.getModelUrl?.(key);
  if (nativeUrl) return nativeUrl;
  return pic.url || null;
}

/** Best available source of the sticker's voice in a language (null when there is none). */
export async function resolveAudioSource(target: ARQRTarget, lang: VoiceLang = 'id', owner: string = target.id): Promise<FileData | string | null> {
  const voice = ownerVoiceOf(target, owner, lang);
  if (!voice) return null;
  const stored = await ARDatabase.getAudioBlob(owner, lang);
  if (stored) return stored;
  const nativeUrl = getAndroidBridge()?.getAudioUrl?.(nativeAudioId(owner, lang));
  if (nativeUrl) return nativeUrl;
  return voice.url || null;
}
