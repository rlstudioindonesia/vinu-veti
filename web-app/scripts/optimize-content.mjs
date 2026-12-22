/**
 * Makes the 3D models of a content folder lighter with the same compressor as the admin upload
 * (src/utils/glbCompress.ts, run in Chromium). Used to renew models that were published before the
 * compressor could simplify shapes, and by the Android test (.github/workflows/android.yml).
 *
 *   node scripts/optimize-content.mjs <folder> [pack.zip]
 *
 * <folder> holds manifest.json + files/ (e.g. public/content, see bundle-content.mjs) and is changed in place.
 * With pack.zip a content pack is written as well, which the admin menu can import ("Impor") and publish.
 * Needs Playwright (not a dependency of this project): `npm i --no-save playwright-core`; CHROME_CHANNEL=chrome uses
 * the installed Chrome.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer } from 'vite';
import { strToU8, zipSync } from 'fflate';

const [dir, zipFile] = process.argv.slice(2);
if (!dir) throw new Error('Pakai: node scripts/optimize-content.mjs <folder> [pack.zip]');
const PARALLEL = Number(process.env.PARALLEL || 2);
const require = createRequire(import.meta.url);
const { chromium } = (() => {
  try {
    return require('playwright-core');
  } catch {
    return require('playwright');
  }
})();

const manifestFile = path.join(dir, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
// Every model with the place that refers to it
const models = manifest.targets.flatMap((t) => [
  ...(t.model ? [{ label: t.qrCode, file: t.model, set: (file, sha, size) => Object.assign(t, { model: file, modelSha: sha, modelSize: size }) }] : []),
  ...(t.assets || []).map((a) => ({ label: `${t.qrCode} ${a.name}`, file: a.file, set: (file, sha, size) => Object.assign(a, { file, sha, size }) })),
]);

const server = await createServer({ logLevel: 'error', server: { port: 5198, strictPort: true } });
await server.listen();
const browser = await chromium.launch(process.env.CHROME_CHANNEL ? { channel: process.env.CHROME_CHANNEL } : {});
let before = 0;
let after = 0;
const queue = [...models];
await Promise.all(
  Array.from({ length: PARALLEL }, async () => {
    for (let m = queue.shift(); m; m = queue.shift()) {
      const source = fs.readFileSync(path.join(dir, m.file));
      let result = null;
      const page = await browser.newPage();
      await page.route('**/__in.glb', (r) => r.fulfill({ body: source }));
      await page.route('**/__out.glb', (r) => {
        result = r.request().postDataBuffer();
        return r.fulfill({ body: 'ok' });
      });
      // Any page of the dev server that does not start the app
      await page.goto('http://localhost:5198/privacy-policy.html');
      const info = await page.evaluate(async () => {
        const { compressGlb } = await import('/src/utils/glbCompress.ts');
        const res = await compressGlb(await (await fetch('/__in.glb')).arrayBuffer(), undefined, { simplify: true });
        await fetch('/__out.glb', { method: 'POST', body: new Blob([res.data]) });
        return { from: res.trianglesBefore, to: res.trianglesAfter };
      });
      await page.close();
      if (!result?.length) throw new Error(`${m.label}: hasil kosong`);
      const sha = crypto.createHash('sha256').update(result).digest('hex');
      const file = `files/${sha}.glb`;
      fs.writeFileSync(path.join(dir, file), result);
      m.set(file, sha, result.length);
      before += source.length;
      after += result.length;
      const mb = (n) => (n / 1e6).toFixed(1);
      console.log(`[ringan] ${m.label}: ${mb(source.length)} -> ${mb(result.length)} MB, ${Math.round(info.from / 1000)}rb -> ${Math.round(info.to / 1000)}rb segitiga`);
    }
  })
);
await browser.close();
await server.close();
fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
// Old model files that nothing refers to any more
const unused = new Set(models.map((m) => m.file).filter((f) => !JSON.stringify(manifest).includes(f)));
unused.forEach((f) => fs.rmSync(path.join(dir, f), { force: true }));
console.log(`[ringan] Semua model: ${(before / 1e6).toFixed(0)} -> ${(after / 1e6).toFixed(0)} MB`);

if (zipFile) {
  const entries = { 'manifest.json': strToU8(JSON.stringify(manifest, null, 2)) };
  for (const name of fs.readdirSync(path.join(dir, 'files'))) {
    entries[`files/${name}`] = [new Uint8Array(fs.readFileSync(path.join(dir, 'files', name))), { level: 0 }];
  }
  fs.writeFileSync(zipFile, zipSync(entries));
}
