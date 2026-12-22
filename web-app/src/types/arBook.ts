export type VoiceLang = 'id' | 'en' | 'tl';
export const VOICE_LANGS: VoiceLang[] = ['id', 'en', 'tl'];

export interface VoiceFile {
  name: string; // original file name
  url?: string; // bundled / online location (used when no local copy exists)
  sha?: string; // SHA-256 and size of the published online file (content packs only)
  size?: number;
}

export interface ARQRTargetAsset {
  id: string;
  name: string;
  fileName: string;
  url?: string; // bundled / online location (used when no local copy exists)
  scale?: number; // Size on the QR when this animation is shown (like modelScale); default = modelScale
  sha?: string; // SHA-256 and size of the published online file (content packs only)
  size?: number;
  // Own voice per language, played when the child taps the character to this animation
  voices?: Partial<Record<VoiceLang, VoiceFile>>;
}

export interface ARQRTarget {
  id: string;
  name: string; // e.g. "Stiker 3D Halaman 1"
  qrCode: string; // The text encoded in the QR sticker
  bookPage?: number;
  // Main 3D model (.GLB). The file itself is stored locally under the target id.
  customGlbFileName?: string;
  customGlbUrl?: string; // bundled / online location of the main model
  customGlbSha?: string; // SHA-256 and size of the published online file (content packs only)
  customGlbSize?: number;
  assets?: ARQRTargetAsset[]; // Extra models for the same QR (tap the object to switch)
  modelScale: number; // Model height relative to the QR sticker width (1.0 = default)
  elevationOffset: number; // Height above the QR, in QR widths
  // Narration voice per language (.mp3, .wav, .m4a), played when the character appears in AR
  voices?: Partial<Record<VoiceLang, VoiceFile>>;
  // Second voice of the main animation per language: when the child taps back to the main
  // animation, the two voices take turns (1st appearance voice 1, next time voice 2, …)
  voices2?: Partial<Record<VoiceLang, VoiceFile>>;
  autoPlayAudio?: boolean;
  // Picture (e.g. the book page) that shows the model too, next to the QR sticker (.jpg/.png).
  // The file itself is stored locally under pictureKey(id).
  picture?: VoiceFile;
  // Second design of the same picture (e.g. another edition of the book): either one shows the model.
  // Stored locally under pictureKey(id, 2).
  picture2?: VoiceFile;
  // Legacy single voice (from before languages): treated as the Indonesian voice
  hasCustomAudio?: boolean;
  customAudioName?: string;
  audioUrl?: string;
  // 'local' = created in the admin panel on this device, 'pack' = installed from a content pack
  source?: 'local' | 'pack';
  createdAt: number;
  updatedAt: number;
}
