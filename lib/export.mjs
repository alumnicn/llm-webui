// ---------------- chat export: long image / PDF ----------------
// The phone wants to share a conversation as one picture or a PDF. System
// long-screenshots and print-to-PDF both mangle the app layout, so we render
// the web app in export mode (?export=<id>: light theme, no chrome, every
// message expanded, HTML previews grown to full height) in the installed
// Chrome and rasterize it here: full-page PNG via clip beyond the viewport,
// or paginated PDF via printToPDF. Same zero-dep raw-CDP machinery as
// browserScrape in lib/browser.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { sleep } from './util.mjs';
import { findChromeExe } from './browser.mjs';

// ---------------- PNG decode / stitch (for long-image exports) ----------------
// Chrome caps a single screenshot raster at ~16384px, so very long conversations
// are captured as vertical tiles and re-stitched here into one full-size PNG.
// Zero-dependency: zlib is built in; filters follow the PNG spec.
const PNG_CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function pngCrc(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = PNG_CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(pngCrc(body));
  return Buffer.concat([len, body, crc]);
}
function pngDecode(buf) {
  let off = 8, w = 0, h = 0, ct = 0;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    off += 12 + len;
    if (type === 'IEND') break;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : ct === 0 ? 1 : 0;
  if (!bpp) throw new Error('png: unsupported color type ' + ct);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const out = Buffer.alloc(h * stride);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const base = y * (stride + 1);
    const ft = raw[base];
    const cur = Buffer.from(raw.subarray(base + 1, base + 1 + stride));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = cur[x];
      if (ft === 1) v = (v + a) & 255;
      else if (ft === 2) v = (v + b) & 255;
      else if (ft === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (ft === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      cur[x] = v;
    }
    cur.copy(out, y * stride);
    prev = cur;
  }
  return { w, h, bpp, data: out };
}
function pngEncode(w, h, bpp, data) {
  const ct = bpp === 4 ? 6 : bpp === 3 ? 2 : 0;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = ct;
  const stride = w * bpp;
  const raw = Buffer.alloc(h * (stride + 1));
  for (let y = 0; y < h; y++) data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
function stitchPng(tiles) {
  const imgs = tiles.map(t => pngDecode(t));
  const w = imgs[0].w, bpp = imgs[0].bpp;
  const h = imgs.reduce((s, im) => s + im.h, 0);
  const data = Buffer.alloc(h * w * bpp);
  let off = 0;
  for (const im of imgs) { im.data.copy(data, off); off += im.h * w * bpp; }
  return pngEncode(w, h, bpp, data);
}

export async function exportCapture(pageUrl, fmt, capMs = 90000) {
  const end = Date.now() + capMs;
  const exe = await findChromeExe();
  if (!exe) throw new Error('no installed Chrome/Edge found for export');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-webui-export-'));
  const proc = spawn(exe, [
    '--headless=new', '--hide-scrollbars',
    '--remote-debugging-port=0', '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--no-sandbox', '--mute-audio', '--lang=zh-CN',
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  const cleanup = () => {
    try { proc.kill(); } catch { }
    setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { } }, 3000);
  };
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    let base = null;
    for (let i = 0; i < 150 && !base; i++) {
      if (Date.now() > end) throw new Error('export timed out: browser startup');
      await sleep(200);
      try {
        const [port, pth] = fs.readFileSync(portFile, 'utf8').split(/\r?\n/);
        if (/^\d{2,5}$/.test(port ?? '') && pth) base = `http://127.0.0.1:${port}`;
      } catch { }
    }
    if (!base) throw new Error('export: browser did not open its debug port');
    let target = null;
    for (let i = 0; i < 80 && !target; i++) {
      if (Date.now() > end) throw new Error('export timed out: no page target');
      await sleep(300);
      try {
        const list = await (await fetch(base + '/json/list', { signal: AbortSignal.timeout(3000) })).json();
        target = (list || []).find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      } catch { }
    }
    if (!target) throw new Error('export: no page target in browser');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.onopen = res;
      ws.onerror = () => rej(new Error('devtools websocket error'));
      setTimeout(() => rej(new Error('devtools websocket timeout')), 10000);
    });
    let seq = 0;
    const pending = new Map();
    ws.onmessage = ev => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    };
    const send = (method, params = {}, timeoutMs = 20000) => new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, res);
      ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('CDP timeout: ' + method)); } }, timeoutMs);
    });
    try {
      await send('Page.enable');
      await send('Page.navigate', { url: pageUrl });
      // The page signals readiness once every message, font and embedded
      // preview frame has settled (see markExportReady in public/app.js).
      let ready = false;
      for (let i = 0; i * 500 < capMs - 10000 && !ready; i++) {
        if (Date.now() > end) break;
        await sleep(500);
        const r = await send('Runtime.evaluate', { expression: 'window.__EXPORT_READY__ === true', returnByValue: true });
        ready = !!(r.result && r.result.result && r.result.result.value === true);
      }
      if (!ready) throw new Error('export timed out waiting for the page to render');
      await sleep(400);
      // Grow embedded preview frames to their real content height (they are
      // same-origin in export mode), then re-measure after any reflow.
      const growFrames = `(()=>{let n=0;document.querySelectorAll('.html-prev__frame').forEach(f=>{try{const h=f.contentDocument&&f.contentDocument.documentElement.scrollHeight;if(h){f.style.height=Math.min(h+4,30000)+'px';n++;}}catch(e){}});return n;})()`;
      await send('Runtime.evaluate', { expression: growFrames, returnByValue: true });
      if (fmt === 'pdf') {
        const r = await send('Page.printToPDF', {
          printBackground: true, transferMode: 'ReturnAsBase64',
          marginTop: 0.4, marginBottom: 0.5, marginLeft: 0.45, marginRight: 0.45,
          paperWidth: 8.27, paperHeight: 11.69,
        }, 60000);
        const data = r.result && r.result.data;
        if (!data) throw new Error('printToPDF returned no data');
        return { type: 'application/pdf', ext: 'pdf', buf: Buffer.from(data, 'base64') };
      }
      // PNG: render at phone width (420 CSS px) so the share raster uses the
      // same mobile typography/spacing the user sees on the phone (the <=640px
      // media queries in app.css: flat bubbles, roomier leading), then measure
      // the true document height and capture beyond the viewport. Clip scale
      // keeps the output under the ~16384px texture cap for long chats.
      const W = 420;
      await send('Emulation.setDeviceMetricsOverride', { width: W, height: 1200, deviceScaleFactor: 1, mobile: false });
      await sleep(700);
      await send('Runtime.evaluate', { expression: growFrames, returnByValue: true });
      // Measure to the bottom of the chat content, not the document: page-level
      // padding below .chat__inner would otherwise raster as dead space.
      const hRes = await send('Runtime.evaluate', {
        expression: `(()=>{const e=document.querySelector('.chat__inner');const fb=e?e.getBoundingClientRect():null;` +
          `return Math.ceil((fb?fb.bottom+window.scrollY:Math.max(document.documentElement.scrollHeight,document.body.scrollHeight))+24);})()`, returnByValue: true,
      });
      let H = Math.ceil(Number(hRes.result && hRes.result.result && hRes.result.result.value) || 1200);
      H = Math.max(600, Math.min(H, 120000));
      await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
      await sleep(500);
      await send('Runtime.evaluate', { expression: growFrames, returnByValue: true });
      const shot = async (clip, timeoutMs) => {
        const r = await send('Page.captureScreenshot', {
          format: 'png', captureBeyondViewport: true, clip,
        }, timeoutMs);
        if (!r.result || !r.result.data) throw new Error('captureScreenshot returned no data');
        return Buffer.from(r.result.data, 'base64');
      };
      if (H <= 16384) {
        // Short conversation: single raster; scale up for sharpness (3x on
        // phones) while staying under the ~16384px texture cap.
        const scale = Math.min(3, 16384 / Math.max(H, 1));
        return { type: 'image/png', ext: 'png', buf: await shot({ x: 0, y: 0, width: W, height: H, scale }, 60000) };
      }
      // Long conversation: capture vertical tiles (each under the texture cap)
      // and stitch them into one full-width PNG. Tiles render at 2x sharpness;
      // TILE is in CSS px so each tile stays at 16000 device px.
      const TILE = 8000;
      const tiles = [];
      for (let y = 0; y < H; y += TILE) {
        tiles.push(await shot({ x: 0, y, width: W, height: Math.min(TILE, H - y), scale: 2 }, 60000));
      }
      return { type: 'image/png', ext: 'png', buf: stitchPng(tiles) };
    } finally {
      try { ws.close(); } catch { }
    }
  } finally {
    cleanup();
  }
}