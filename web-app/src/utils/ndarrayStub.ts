/**
 * Stand-in for ndarray / ndarray-pixels / ndarray-lanczos (aliased in vite.config.ts). glTF-Transform
 * imports them for pixel-level texture tools that glbCompress.ts never uses (it re-encodes textures
 * with the browser canvas). The real packages compile code at runtime (new Function), which the
 * Content-Security-Policy of the web version forbids. `prune` only probes pixels inside a try/catch,
 * so a failing call here just skips that probe.
 */
const unavailable = (): never => {
  throw new Error('ndarray tools are not included in this build');
};

export const getPixels = async (): Promise<never> => unavailable();
export const savePixels = async (): Promise<never> => unavailable();
export const lanczos2 = unavailable;
export const lanczos3 = unavailable;
export default unavailable;
