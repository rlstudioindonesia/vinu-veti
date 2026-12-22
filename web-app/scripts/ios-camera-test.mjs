/**
 * Test build only (GitHub Actions, ios.yml and android.yml): puts a fake camera into the copied app, because
 * the simulator / emulator has none that sees a book. The camera "sees" a sticker (QR), then a book page picture, both moving a little,
 * and the script taps through the app like a child would. A voice that starts means that the sticker was read AND
 * its 3D model was shown (App.tsx plays it only then). Results are printed as "[VVTEST] …".
 *
 * Usage, after the app was built (default folder: iPhone): node scripts/ios-camera-test.mjs [folder with index.html]
 */
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';

const dir = process.argv[2] || 'ios/App/App/public';
const content = JSON.parse(fs.readFileSync(path.join(dir, 'content/manifest.json'), 'utf8'));
const usable = content.targets.filter((t) => t.model && t.voices?.id);
const scenes = [];
for (const t of usable.slice(0, 3)) {
  scenes.push({ name: `QR ${t.qrCode}`, title: t.name, img: await QRCode.toDataURL(t.qrCode, { width: 600, margin: 2 }), size: 0.55 });
}
const withPicture = usable.find((t) => t.picture?.file);
if (withPicture) scenes.push({ name: `gambar ${withPicture.qrCode}`, title: withPicture.name, img: `./content/${withPicture.picture.file}`, size: 0.85 });
if (scenes.length === 0) throw new Error('Tidak ada stiker lengkap (model + suara) untuk dites');

function runner(scenes) {
  const log = (m) => console.log(`[VVTEST] ${m}`);
  window.addEventListener('error', (e) => log(`ERROR ${e.message}`));
  window.addEventListener('unhandledrejection', (e) => log(`ERROR ${e.reason}`));
  const canvas = document.createElement('canvas');
  canvas.width = 720;
  canvas.height = 1280;
  const g = canvas.getContext('2d');
  let current = null;
  const draw = () => {
    g.fillStyle = '#b9a58a';
    g.fillRect(0, 0, 720, 1280);
    if (current?.el.complete && current.el.naturalWidth) {
      const s = performance.now() / 1000;
      const w = 720 * current.size;
      const h = (w * current.el.naturalHeight) / current.el.naturalWidth;
      g.save();
      g.translate(360 + 25 * Math.sin(s), 700 + 20 * Math.cos(s * 0.8));
      g.rotate(0.06 * Math.sin(s * 0.7));
      g.fillStyle = '#fff';
      g.fillRect(-w / 2 - 20, -h / 2 - 20, w + 40, h + 40);
      g.drawImage(current.el, -w / 2, -h / 2, w, h);
      g.restore();
    }
  };
  setInterval(draw, 33);
  draw();
  const media = navigator.mediaDevices;
  log(`info secure=${isSecureContext} getUserMedia=${typeof media.getUserMedia} subtle=${!!crypto.subtle} url=${location.origin}`);
  // On the prototype: iPhone (WebKit) ignores a replacement on navigator.mediaDevices itself. The
  // simulator's own test camera is opened first, to check that the app may use the camera.
  const realCamera = MediaDevices.prototype.getUserMedia;
  MediaDevices.prototype.getUserMedia = async function (c) {
    try {
      const s = await realCamera.call(this, c);
      s.getTracks().forEach((t) => t.stop());
      log('OK izin kamera: kamera bisa dibuka');
    } catch (e) {
      log(`izin kamera: ${e.name}`);
    }
    return canvas.captureStream(30);
  };
  const played = [];
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    const p = play.call(this);
    if (this instanceof HTMLAudioElement && !this.src.startsWith('data:')) p.then(() => played.push(performance.now()), (e) => log(`suara GAGAL ${e}`));
    return p;
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (f, ms) => {
    for (const end = performance.now() + ms; performance.now() < end; await wait(200)) {
      const v = f();
      if (v) return v;
    }
    return null;
  };
  const tap = async (re) => {
    const b = await until(() => [...document.querySelectorAll('button')].find((x) => re.test(x.textContent)), 40000);
    if (!b) throw new Error(`tombol ${re} tidak ada`);
    b.click();
  };
  (async () => {
    try {
      await tap(/Bahasa Indonesia/);
      await wait(1500);
      await until(() => !/belum tersedia/i.test(document.body.innerText), 60000);
      log('SHOT beranda');
      await wait(12000);
      await tap(/BUKA KAMERA/i);
      await tap(/Saya Mengerti/i);
      let ok = 0;
      for (const scene of scenes) {
        const el = new Image();
        el.src = scene.img;
        played.length = 0;
        current = { ...scene, el };
        const start = performance.now();
        // The voice AND the character of this very sticker (a slow phone may still play the previous one)
        const shown = () => document.body.innerText.includes(scene.title) && window.__vvAR?.presence > 0.9;
        const t = await until(() => played[0] && shown() && performance.now(), 90000);
        let frames = 0;
        let on = true;
        const count = () => {
          frames++;
          if (on) requestAnimationFrame(count);
        };
        requestAnimationFrame(count);
        await wait(2500);
        on = false;
        if (t) ok++;
        log(`${t ? 'OK' : 'GAGAL'} ${scene.name}: ${t ? `karakter + suara muncul setelah ${((t - start) / 1000).toFixed(1)} detik` : 'tidak muncul dalam 90 detik'}, ${(frames / 2.5).toFixed(0)} fps, karakter digambar ${window.__vvAR?.draw ?? '-'} kali/detik`);
        log(`SHOT ${scene.name.replace(/\W+/g, '-')}`);
        await wait(4000);
        current = null;
        await until(() => !(window.__vvAR?.presence > 0), 20000);
        await wait(3000);
      }
      log(`SELESAI ${ok}/${scenes.length}`);
    } catch (e) {
      log(`SELESAI gagal: ${e.message}`);
    }
  })();
}

const file = path.join(dir, 'index.html');
const html = fs.readFileSync(file, 'utf8');
if (html.includes('[VVTEST]')) throw new Error('Kamera tiruan sudah dipasang');
fs.writeFileSync(file, html.replace('<head>', () => `<head><script>(${runner})(${JSON.stringify(scenes).replace(/</g, '\\u003c')})</script>`));
console.log(`Kamera tiruan dipasang: ${scenes.map((s) => s.name).join(', ')}`);
