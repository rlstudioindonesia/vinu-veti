/// <reference lib="webworker" />
/**
 * Decodes QR codes off the main thread (see zxingQr.ts / barcodeScanner.ts): the AR view keeps
 * drawing while a frame is decoded. Used whenever ZXing reads (iPhone/iPad always, Android in the dark).
 */
import { decodeGray, toGray } from './zxingQr';

self.onmessage = (e: MessageEvent) => {
  const m = e.data as { id: number; rgba: ArrayBuffer; w: number; h: number; dark: boolean };
  let result = null;
  try {
    result = decodeGray(toGray(new Uint8ClampedArray(m.rgba), m.w, m.h, m.dark), m.w, m.h);
  } catch {
    result = null;
  }
  (self as unknown as Worker).postMessage({ id: m.id, result });
};
