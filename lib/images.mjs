// ---------------- image tools: web image search + local ComfyUI generation ----------------
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { webuiSearchConfig, desktopSearchConfig } from './search.mjs';
import { FETCH_UA } from './util.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMFY_PORTS = [8189, 8188]; // 8189 = the ComfyUI the user embeds, 8188 = fallback we start ourselves
const COMFY_PY = 'F:\\ComfyUI\\ComfyUI\\.venv\\Scripts\\pythonw.exe'; // 无控制台版：后台静默常驻，关窗口不会带着它死（standalone-env 里没有 torch，2026-12-26 实测）
const COMFY_MAIN = 'F:\\ComfyUI\\ComfyUI\\main.py';
const COMFY_CWD = 'F:\\ComfyUI';
export const GEN_DIR = path.join(ROOT, 'gen');
let comfyProc = null;
let comfyBase = null;

async function comfyReady(ms = 2500) {
  for (const p of COMFY_PORTS) {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/system_stats`, { signal: AbortSignal.timeout(ms) });
      if (r.ok) { comfyBase = `http://127.0.0.1:${p}`; return true; }
    } catch { }
  }
  return false;
}

/** ComfyUI runs headless on 8188; started on demand, then kept by the OS process. */
export async function ensureComfy() {
  if (await comfyReady()) return true;
  if (!comfyProc || comfyProc.exitCode != null) {
    const { spawn } = await import('node:child_process');
    comfyProc = spawn(COMFY_PY, ['-s', COMFY_MAIN, '--port', '8188', '--disable-auto-launch'], {
      cwd: COMFY_CWD, detached: true, stdio: 'ignore', windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }, // 否则自定义节点 banner 里的 emoji 撞 GBK 编码，启动直接崩
    });
    comfyProc.unref();
  }
  for (let i = 0; i < 90; i++) { // cold start loads torch + custom nodes; be patient once
    await new Promise(r => setTimeout(r, 2000));
    if (await comfyReady()) return true;
  }
  return false;
}

/** Text-to-image through the local Z-Image-Turbo workflow; returns a /gen/<file> path. */
export async function comfyGenerate(prompt, width = 1024, height = 1024) {
  const seed = Math.floor(Math.random() * 2 ** 31);
  const prefix = 'webui-' + Date.now().toString(36);
  const workflow = {
    '28': { class_type: 'UNETLoader', inputs: { unet_name: 'z_image_turbo_bf16.safetensors', weight_dtype: 'default' } },
    '30': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen_3_4b.safetensors', type: 'lumina2', device: 'default' } },
    '29': { class_type: 'VAELoader', inputs: { vae_name: 'ae.safetensors' } },
    '27': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['30', 0] } },
    '33': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['27', 0] } },
    '13': { class_type: 'EmptySD3LatentImage', inputs: { width, height, batch_size: 1 } },
    '11': { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['28', 0], shift: 3, sampling: 'flow' } },
    '3': { class_type: 'KSampler', inputs: { model: ['11', 0], seed, steps: 8, cfg: 1, sampler_name: 'res_multistep', scheduler: 'simple', positive: ['27', 0], negative: ['33', 0], latent_image: ['13', 0], denoise: 1 } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['29', 0] } },
    '9': { class_type: 'SaveImage', inputs: { images: ['8', 0], filename_prefix: prefix } },
  };
  const post = await fetch(comfyBase + '/prompt', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: 'llm-webui', prompt: workflow }),
    signal: AbortSignal.timeout(15000),
  });
  if (!post.ok) throw new Error('ComfyUI rejected the prompt (HTTP ' + post.status + ').');
  const { prompt_id } = await post.json();
  for (let i = 0; i < 150; i++) { // up to 5 min; the turbo workflow itself is usually far faster
    await new Promise(r => setTimeout(r, 2000));
    let hist = null;
    try {
      const r = await fetch(`${comfyBase}/history/${prompt_id}`, { signal: AbortSignal.timeout(5000) });
      if (r.ok) hist = await r.json();
    } catch { continue; }
    const images = hist?.[prompt_id]?.outputs
      ? Object.values(hist[prompt_id].outputs).flatMap(o => o.images || [])
      : [];
    if (images.length) {
      const src = path.join(COMFY_CWD, 'ComfyUI', 'output', images[0].subfolder || '', images[0].filename);
      if (!fs.existsSync(src)) throw new Error('ComfyUI finished but the output file is missing.');
      fs.mkdirSync(GEN_DIR, { recursive: true });
      const dest = path.join(GEN_DIR, path.basename(src));
      fs.copyFileSync(src, dest);
      return '/gen/' + path.basename(dest);
    }
  }
  throw new Error('ComfyUI generation timed out.');
}

/** Keyless image fallback: Wikimedia Commons (free-licensed media, stable API). */
export async function commonsImages(query, limit = 5) {
  const u = 'https://commons.wikimedia.org/w/api.php?action=query&generator=search'
    + '&gsrsearch=' + encodeURIComponent('filetype:bitmap ' + query)
    + '&gsrnamespace=6&gsrlimit=' + limit
    + '&prop=imageinfo&iiprop=url|mime&iiurlwidth=900&format=json';
  const r = await fetch(u, { headers: { 'user-agent': FETCH_UA }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) return [];
  const j = await r.json();
  return Object.values(j.query?.pages || {}).map(p => {
    const ii = p.imageinfo && p.imageinfo[0];
    const url = ii && (ii.thumburl || ii.url);
    return url && /jpeg|png|webp/i.test((ii && ii.mime) || url)
      ? { url, alt: String(p.title || '').replace(/^File:/, '').replace(/\.[a-z0-9]+$/i, ''), source: 'Wikimedia Commons' }
      : null;
  }).filter(Boolean);
}

/** Real photos via the keyed provider (Exa returns per-page image links); Commons otherwise. */
/** Save an inline data: URL (from image search) into gen/ and return its short
 * /gen/<file> path, so the 100+ KB base64 blob never rides along in chat text.
 * Returns null if the URL is not a decodable image data URL. */
export async function saveDataUrlImage(dataUrl) {
  try {
    const m = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(String(dataUrl).trim());
    if (!m) return null;
    const mime = m[1].toLowerCase();
    const ext = ({ 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' })[mime] || 'img';
    const buf = Buffer.from(m[2], 'base64');
    if (!buf.length) return null;
    try { fs.mkdirSync(GEN_DIR, { recursive: true }); } catch { }
    const file = path.join(GEN_DIR, `web-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.${ext}`);
    await fs.promises.writeFile(file, buf);
    return '/gen/' + path.basename(file);
  } catch { return null; }
}

export async function webImages(query, limit = 6) {
  const cfg = webuiSearchConfig() || desktopSearchConfig();
  if (cfg && cfg.provider === 'exa' && cfg.key) {
    const r = await fetch('https://api.exa.ai/search', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + cfg.key, 'content-type': 'application/json' },
      body: JSON.stringify({
        query, type: 'auto', numResults: 8,
        contents: { extras: { imageLinks: 2, richImageLinks: 2 } },
      }),
      signal: AbortSignal.timeout(25000),
    });
    if (r.ok) {
      const j = await r.json();
      const out = [];
      for (const res of j.results || []) {
        for (const im of (res.extras && res.extras.richImageLinks) || []) out.push({ url: im.url, alt: im.alt || res.title || '', source: res.url });
        for (const u of (res.extras && res.extras.imageLinks) || []) out.push({ url: u, alt: res.title || '', source: res.url });
      }
      const seen = new Set();
      const clean = out.filter(i => i.url && !/\.svg(\?|$)/i.test(i.url) && !seen.has(i.url) && seen.add(i.url)).slice(0, limit);
      if (clean.length) return clean;
    }
  }
  return commonsImages(query, limit);
}