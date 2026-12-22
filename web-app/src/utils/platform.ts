/** Platform helpers for the web / iPhone version (the Android app runs the same code in a WebView). */

export function isIOS(): boolean {
  const ua = navigator.userAgent;
  // iPadOS reports itself as a Mac, but has touch
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

/** Opened from the home screen icon (installed web app). */
export function isStandalone(): boolean {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

/** An Android phone or tablet (the browser; the Play Store app is isAndroidApp). */
export function isAndroid(): boolean {
  return /Android/i.test(navigator.userAgent);
}

/**
 * A browser inside another app on Android (Facebook, Instagram, a plain WebView…): it cannot install
 * web apps, the link has to be opened in Chrome first.
 */
export function isAndroidInAppBrowser(): boolean {
  const ua = navigator.userAgent;
  return isAndroid() && (/; wv\)/.test(ua) || /FBAN|FBAV|FB_IAB|Instagram|Line\/|MicroMessenger/.test(ua));
}

export function isAndroidApp(): boolean {
  return !!(window as unknown as { AndroidBridge?: unknown }).AndroidBridge;
}

/** The iPhone/iPad app from Apple (TestFlight / App Store), built with `npm run build:ios`. */
export function isIOSApp(): boolean {
  return import.meta.env.MODE === 'ios';
}

type PermissionApi = { requestPermission?: () => Promise<'granted' | 'denied'> };

/**
 * iPhone/iPad only give motion sensor data (used to keep the character steady) after the user
 * allows it. Must be called directly from a tap. Does nothing on other devices.
 */
export async function requestMotionPermission(): Promise<void> {
  const req = (window.DeviceMotionEvent as unknown as PermissionApi | undefined)?.requestPermission;
  if (typeof req !== 'function') return;
  try {
    await req.call(window.DeviceMotionEvent);
  } catch {
    // Denied or not possible: AR still works with the camera only
  }
}

/**
 * Budget phones (≤ 3 GB RAM or ≤ 4 CPU cores): big / detailed models are scaled down a little more
 * there so the AR view stays smooth. iPhones do not report RAM, so they count as capable.
 */
export function isLowEndDevice(): boolean {
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  const cores = navigator.hardwareConcurrency || 8;
  return (mem !== undefined && mem <= 3) || cores <= 4;
}

/**
 * Safari on iPhone/iPad closes a page that uses too much memory (it reloads or shows "a problem
 * occurred"), at a much lower limit than Android browsers. Big textures, a large canvas and models
 * decoded ahead of time are kept small there, like on budget phones.
 */
export function isMemoryConstrained(): boolean {
  return isLowEndDevice() || isIOS();
}
