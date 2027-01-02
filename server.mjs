// LLM WebUI 閳?zero-dependency chat server for the Strata Desktop engine.
// Proxies the engine (OpenAI-compatible, auto-discovered) to the browser as SSE.
// Chat history is shared with the desktop app: the Strata host (/api/chats, one
// JSON file per chat in %USERPROFILE%\.strata\data\chats) is proxied through here.
// Usage: node server.mjs   (env overrides: PORT, STRATA_URL, STRATA_API_KEY, STRATA_HOST_URL)
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';


// Domain modules split out of this file for readability — same behavior, smaller
// file: lib/util.mjs (http helpers), lib/stt.mjs (speech-to-text worker),
// lib/browser.mjs (built-in browser scraping), lib/export.mjs (chat export),
// lib/search.mjs (web search + wiki), lib/images.mjs (image tools),
// lib/douyin.mjs (Douyin parse + transcript), lib/tools.mjs (tool dispatch).
import { MIME, serveFile, readBody, json, lanAddresses } from './lib/util.mjs';
import { runStt, sttSpawn } from './lib/stt.mjs';
import { exportCapture } from './lib/export.mjs';
import { GEN_DIR } from './lib/images.mjs';
import { parseDouyin, transcribeDouyin, douyinStats } from './lib/douyin.mjs';
import { parseXhs, transcribeXhs, xhsStats } from './lib/xhs.mjs';
import { parseSph, transcribeSph, sphStats } from './lib/channels.mjs';
// lib/twitter.mjs is intentionally kept out of the public GitHub mirror
// (see .gitignore): load it optionally so the server still starts without it
// (the /api/twitter endpoint simply won't exist in that case).
let parseTwitter = null;
let twitterStats = () => ({ recent: 0, fails: 0, failRate: 0 });
try { ({ parseTwitter, twitterStats } = await import('./lib/twitter.mjs')); } catch {}
import { runTool } from './lib/tools.mjs';
import { tokens as memTokens, recall as memRecall } from './lib/memory.mjs';
import { backupChats, backupStats, scheduleBackup } from './lib/backup.mjs';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 18000);
const HOST = '0.0.0.0';

// ---------------- https (for phone mic access) ----------------
// Browsers only allow the microphone / speech recognition on secure origins,
// so phones on http://<lan-ip> cannot dictate. We serve the same app over a
// self-signed certificate on PORT+443; the phone accepts the warning once.
const TLS_KEY = path.join(__dirname, 'server.key');
const TLS_CRT = path.join(__dirname, 'server.crt');
const TLS_PORT = Number(process.env.PORT_TLS || PORT + 443);
let tlsPort = 0; // set below once the https server is up; reported via /api/backends

function findOpenSSL() {
  const candidates = [
    'openssl',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
  ];
  for (const c of candidates) {
    try { execSync(`"${c}" version`, { stdio: 'ignore', windowsHide: true }); return c; } catch { }
  }
  return null;
}

// ffmpeg for /api/img-convert (HEIC/AVIF -> JPEG). Resolved once, cached.
const FFMPEG_CANDIDATES = [
  process.env.FFMPEG_PATH,
  'ffmpeg',
  path.join(process.env.LOCALAPPDATA || '', 'VideoCaptioner', 'resource', 'bin', 'ffmpeg.exe'),
  path.join(__dirname, 'bin', 'ffmpeg.exe'),
].filter(Boolean);
let ffmpegCached;
function findFfmpeg() {
  if (ffmpegCached !== undefined) return ffmpegCached;
  ffmpegCached = null;
  for (const c of FFMPEG_CANDIDATES) {
    try { execSync(`"${c}" -version`, { stdio: 'ignore', windowsHide: true }); ffmpegCached = c; break; } catch { }
  }
  return ffmpegCached;
}

// Convert arbitrary image bytes to a downscaled JPEG b64 string. Shared by
// /api/img-convert (client upload path) and the /api/chat sanitization pass
// (old stored messages that still carry HEIC/AVIF the engine cannot read).
async function convertToJpeg(b64) {
  const ff = findFfmpeg();
  if (!ff) throw new Error('no ffmpeg on this machine');
  const stem = path.join(os.tmpdir(), `imgconv-${Date.now()}-${process.pid}`);
  const src = stem + '.img', dst = stem + '.jpg';
  await fs.promises.writeFile(src, Buffer.from(b64, 'base64'));
  try {
    await new Promise((resolve, reject) => {
      const p = spawn(ff, ['-y', '-hide_banner', '-loglevel', 'error', '-i', src,
        '-frames:v', '1', '-q:v', '3', '-vf', 'scale=min(1600\\,iw):-2', dst], { windowsHide: true });
      p.on('error', reject);
      p.on('close', code => (code === 0 ? resolve() : reject(new Error('ffmpeg exit ' + code))));
    });
    return (await fs.promises.readFile(dst)).toString('base64');
  } finally {
    fs.promises.unlink(src).catch(() => { });
    fs.promises.unlink(dst).catch(() => { });
  }
}

// Magic-byte sniff: the engine (PIL) decodes png/jpeg/gif/webp only. Anything
// else in a stored image part (HEIC mislabeled as image/png from old phone
// uploads) makes it 400 the whole request, killing the reply.
function engineImageOk(b64) {
  const head = Buffer.from(b64.slice(0, 16), 'base64');
  const h = head.toString('hex');
  if (h.startsWith('ffd8ff') || h.startsWith('89504e47') || h.startsWith('47494638')) return true;
  return h.startsWith('52494646') && head.slice(8, 12).toString('latin1') === 'WEBP';
}

// Rewrite every image_url part whose bytes the engine cannot read: convert
// via ffmpeg in place, or degrade to a text note if conversion fails.
async function sanitizeImageParts(messages) {
  for (const m of messages) {
    if (!m || !Array.isArray(m.content)) continue;
    for (const p of m.content) {
      if (!p || p.type !== 'image_url' || !p.image_url || typeof p.image_url.url !== 'string') continue;
      const url = p.image_url.url;
      const comma = url.indexOf('base64,');
      if (comma < 0) continue; // remote http(s) url: engine handles it itself
      const b64 = url.slice(comma + 7);
      if (engineImageOk(b64)) continue;
      try {
        p.image_url.url = 'data:image/jpeg;base64,' + (await convertToJpeg(b64));
      } catch {
        p.type = 'text';
        p.text = '[image skipped: unsupported format]';
        delete p.image_url;
      }
    }
  }
}

// The desktop UI renders user pictures only from message.photos[{id,name}]:
// the id is resolved against device-local IndexedDB, and (via a bundle patch)
// against the host upload store. The webui client stores inline images
// [{dataUrl}] instead, so phone uploads were invisible on desktop. Register
// each inline image once in the host upload store and mirror it into photos.
// Idempotent: messages that already carry photos are left alone.
const UPLOAD_IMAGE_MAX = 6 * 1024 * 1024;
async function ensurePhotos(session, base) {
  const msgs = session && session.messages;
  if (!Array.isArray(msgs) || !msgs.length) return 0;
  let added = 0;
  for (const m of msgs) {
    if (!m || !Array.isArray(m.images) || !m.images.length) continue;
    if (Array.isArray(m.photos) && m.photos.length) continue;
    const photos = [];
    for (const im of m.images) {
      const url = im && (im.dataUrl || im.url);
      if (typeof url !== 'string') continue;
      const comma = url.indexOf('base64,');
      if (comma < 0) continue;
      let b64 = url.slice(comma + 7);
      let bytes = Buffer.from(b64, 'base64');
      const head = bytes.subarray(0, 4).toString('hex');
      const isPng = head.startsWith('89504e47');
      const isJpeg = head.startsWith('ffd8ff');
      const isWebp = head.startsWith('52494646') && bytes.subarray(8, 12).toString('latin1') === 'WEBP';
      const kind = isPng ? 'png' : isWebp ? 'webp' : isJpeg ? 'jpeg' : null;
      // Host accepts png/jpeg/webp only, and caps a picture at 6 MB: convert
      // anything else (heic/gif/oversized) to a downscaled JPEG first.
      if (!kind || bytes.length > UPLOAD_IMAGE_MAX) {
        try { b64 = await convertToJpeg(b64); bytes = null; } catch { continue; }
      }
      const name = String(im.name || (kind ? `picture.${kind === 'jpeg' ? 'jpg' : kind}` : 'picture.jpg')).slice(0, 256);
      try {
        const tk = await windowToken();
        const r = await fetch(base + '/api/chat/upload?sessionId=' + encodeURIComponent(String(session.id || '')) +
          '&name=' + encodeURIComponent(name), {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-strata-client': 'strata-webui', ...(tk ? { 'x-strata-token': tk } : {}) },
          body: JSON.stringify({ name, dataUrl: 'data:image/' + (kind || 'jpeg') + ';base64,' + b64 }),
        });
        const j = await r.json();
        const f = Array.isArray(j.files) ? j.files[0] : null;
        if (f && f.id) { photos.push({ id: f.id, name }); added++; }
      } catch { /* leave this picture without a photos mirror */ }
    }
    if (photos.length) m.photos = photos;
  }
  return added;
}

// Tailscale IPv4 of this machine (null when not installed / not logged in).
function tailscaleIp() {
  const ts = 'C:\\Program Files\\Tailscale\\tailscale.exe';
  try {
    const out = execSync(`"${ts}" ip -4`, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 4000 }).toString();
    const first = out.trim().split(/\r?\n/)[0];
    return /^\d+\.\d+\.\d+\.\d+$/.test(first) ? first : null;
  } catch { return null; }
}

// True when the cert's SAN already lists every name we need (avoids
// needless regeneration; a stale cert means a new interface appeared).
function certCoversNames(crtPath, names) {
  const openssl = findOpenSSL();
  if (!openssl || !fs.existsSync(crtPath)) return false;
  try {
    const out = execSync(`"${openssl}" x509 -in "${crtPath}" -noout -ext subjectAltName`,
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).toString();
    return names.every(n => out.includes(n));
  } catch { return false; }
}

function ensureTlsCert() {
  const names = [...new Set(['localhost', '127.0.0.1', ...lanAddresses(), os.hostname(), tailscaleIp()].filter(Boolean))];
  if (fs.existsSync(TLS_KEY) && fs.existsSync(TLS_CRT) && certCoversNames(TLS_CRT, names)) return true;
  const openssl = findOpenSSL();
  if (!openssl) return false;
  const san = names.map(n => (/^\d+\.\d+\.\d+\.\d+$/.test(n) ? 'IP:' + n : 'DNS:' + n)).join(',');
  try {
    execSync(`"${openssl}" req -x509 -newkey rsa:2048 -nodes -keyout "${TLS_KEY}" -out "${TLS_CRT}" `
      + `-days 3650 -subj "/CN=strata-webui" -addext "subjectAltName=${san}"`,
      { stdio: 'ignore', windowsHide: true, cwd: __dirname });
    return fs.existsSync(TLS_KEY) && fs.existsSync(TLS_CRT);
  } catch { return false; }
}

// ---------------- backend discovery ----------------

// Strata Desktop writes one JSON per native instance under
// %USERPROFILE%\.strata\data\native-instances. Each has { port, api_key, model_name, host }.
// Old instances linger, so several files can point at the same port with stale
// keys 閳?discovery tries them newest-first until one authenticates.
const NATIVE_DIR = path.join(os.homedir(), '.strata', 'data', 'native-instances');

function strataCandidates() {
  // env override wins
  if (process.env.STRATA_URL) {
    return [{ url: process.env.STRATA_URL, apiKey: process.env.STRATA_API_KEY || '' }];
  }
  const out = [];
  let files = [];
  try { files = fs.readdirSync(NATIVE_DIR).filter(f => f.endsWith('.json')); } catch { return out; }
  const withTime = files.map(f => {
    try { return { f, mtime: fs.statSync(path.join(NATIVE_DIR, f)).mtimeMs }; }
    catch { return { f, mtime: 0 }; }
  }).sort((a, b) => b.mtime - a.mtime);
  for (const { f } of withTime) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(NATIVE_DIR, f), 'utf8')); } catch { continue; }
    if (j.port && j.host) out.push({ url: `http://${j.host}:${j.port}`, apiKey: j.api_key || '' });
  }
  // dedupe by url keeping first (newest) occurrence
  const seen = new Set(), dedup = [];
  for (const c of out) { if (!seen.has(c.url)) { seen.add(c.url); dedup.push(c); } }
  return dedup;
}

// Returns the candidate whose API key actually works, or null.
async function discoverStrata() {
  for (const c of strataCandidates()) {
    const ok = await probeStrata(c.url, c.apiKey);
    if (ok) return { ...c, health: ok };
  }
  return null;
}

async function probeStrata(url, apiKey) {
  try {
    const r = await fetch(url + '/health', {
      headers: apiKey ? { authorization: 'Bearer ' + apiKey } : {},
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

// Cache backend state briefly so the phone UI polling /api/backends is cheap.
let backendCache = { at: 0, data: null };
async function getBackends(force = false) {
  if (!force && backendCache.data && Date.now() - backendCache.at < 4000) return backendCache.data;

  const out = [];

  const s = await discoverStrata();
  if (s) {
    let models = [];
    try {
      const r = await fetch(s.url + '/v1/models', {
        headers: s.apiKey ? { authorization: 'Bearer ' + s.apiKey } : {},
        signal: AbortSignal.timeout(4000),
      });
      const j = await r.json();
      models = (j.data || []).map(m => ({
        id: m.id,
        label: m.id,
        context: m.context_length || m.max_model_len || null,
        vision: !!(s.health && s.health.images),
      }));
    } catch { /* models unavailable */ }
    out.push({
      id: 'strata', label: 'Strata Desktop', online: true,
      url: s.url, models,
      detail: s.health ? { model: s.health.model, context: s.health.max_context, family: s.health.family } : null,
    });
  }

  backendCache = { at: Date.now(), data: out };
  return out;
}

// ---------------- host (chat store) discovery ----------------

// The Strata host is the App Host that owns the shared chat store. It listens on
// a dynamic loopback port, so it is found by probing every listening TCP port's
// /api/health: the App Host answers { ok: true, uptimeSec: <number> } (the engine
// on 18500 serves /health, not /api/health). Cached; re-probed on failure.
let hostCache = { at: 0, url: null };
async function hostUrl(force = false) {
  if (process.env.STRATA_HOST_URL) return process.env.STRATA_HOST_URL;
  if (!force && Date.now() - hostCache.at < 15000) return hostCache.url;
  let lines = '';
  try { lines = execSync('netstat -ano -p TCP', { encoding: 'utf8', timeout: 5000 }); } catch { lines = ''; }
  const ports = new Set();
  for (const line of lines.split('\n')) {
    const m = /^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING/i.exec(line.trim());
    if (!m) continue;
    const name = m[1].replace(/^\[|\]$/g, '');
    if (/^(127\.0\.0\.1|::1|localhost)$/i.test(name)) ports.add(Number(m[2]));
  }
  const probes = [...ports].sort((a, b) => a - b).map(async (p) => {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/api/health`, { signal: AbortSignal.timeout(1200) });
      if (!r.ok) return null;
      const j = await r.json();
      return (j && j.ok === true && typeof j.uptimeSec === 'number' && j.service !== 'strata') ? `http://127.0.0.1:${p}` : null;
    } catch { return null; }
  });
  const found = (await Promise.all(probes)).find(Boolean) || null;
  hostCache = { at: Date.now(), url: found };
  return found;
}

// ---------------- host window token ----------------

// The desktop app spawns the host with a per-launch secret (STRATA_WINDOW_TOKEN)
// and then strips it from the child's environment, so the secret lives only in
// the host's request-guard closure and the desktop's memory - no HTTP endpoint
// hands it out. Every mutating proxied request (PUT/DELETE /api/chats, uploads,
// chat mode) needs it as `x-strata-token`; without it the guard answers 403
// before routing, which silently broke chat saves and the live conversation list.
// Recovery: scan the host process's memory for the token's shape (64 lowercase
// hex) with tools/find-window-token.ps1, then verify candidates by probe - a
// wrong token is rejected with 403, any other status confirms a hit. Cached;
// a 403 forces one rescan (the token changes whenever the desktop restarts).
let tokenCache = { at: 0, token: null };
let tokenScan = null;
function hostPidFor(port) {
  let lines = '';
  try { lines = execSync('netstat -ano -p TCP', { encoding: 'utf8', timeout: 5000, windowsHide: true }); } catch { return 0; }
  for (const line of lines.split('\n')) {
    const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line.trim());
    if (m && m[1] === String(port)) return Number(m[2]);
  }
  return 0;
}
async function windowToken(force = false) {
  if (process.env.STRATA_WINDOW_TOKEN) return process.env.STRATA_WINDOW_TOKEN;
  if (!force && tokenCache.token && Date.now() - tokenCache.at < 10 * 60 * 1000) return tokenCache.token;
  if (tokenScan) return tokenScan;
  tokenScan = (async () => {
    try {
      const base = await hostUrl(true);
      if (!base) return null;
      const pid = hostPidFor(new URL(base).port);
      if (!pid) return null;
      const ps1 = path.join(__dirname, 'tools', 'find-window-token.ps1');
      const out = execSync(`powershell -NoProfile -ExecutionPolicy Bypass -File "${ps1}" -ProcId ${pid}`,
        { encoding: 'utf8', timeout: 120000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
      const candidates = [...new Set(out.split(/\r?\n/).map(s => s.trim()).filter(s => /^[0-9a-f]{64}$/.test(s)))];
      for (const cand of candidates.slice(0, 800)) {
        let status = 0;
        try {
          const r = await fetch(base + '/api/chats/__wptoken__', {
            method: 'DELETE',
            headers: { 'x-strata-client': 'strata-webui', 'x-strata-token': cand },
            signal: AbortSignal.timeout(3000),
          });
          status = r.status;
        } catch { continue; }
        // The guard answers 403 for a wrong token before routing; 400/404/405/409
        // (probe chat does not exist) mean the token passed.
        if ([200, 400, 404, 405, 409].includes(status)) {
          tokenCache = { at: Date.now(), token: cand };
          console.log(`[host-token] recovered the window token for host pid ${pid} (probe -> ${status})`);
          return cand;
        }
      }
      console.log(`[host-token] ${candidates.length} candidates scanned, none accepted`);
      return null;
    } catch (e) {
      console.log('[host-token] scan failed: ' + (e && e.message ? e.message : e));
      return null;
    } finally { tokenScan = null; }
  })();
  return tokenScan;
}

// ---------------- chat proxying ----------------

// Normalises both backends into SSE: `data: {"delta":{"content"|"reasoning_content":...}}`
// terminated by `data: [DONE]`. Errors are sent as `data: {"error": "..."}`.

// The desktop composer's thinking menu word (Off/Low/Medium/High/X-High/Max)
// becomes a top-level `reasoning_effort` on the engine request, exactly like the
// host's own chat path: Qwen4 passes its four words through, other local models
// map Off閳姧one and Max/X-High閳姍igh.
function effortWordFor(model, thinking) {
  const t = String(thinking || '').toLowerCase();
  if (!t) return null;
  if (/qwen4/i.test(String(model || ''))) return ['off', 'low', 'high', 'xhigh'].includes(t) ? t : null;
  return { off: 'none', max: 'high', xhigh: 'high' }[t] || t;
}

// ---------------- tools (web search / web fetch) ----------------

// The desktop agent's web tools, mirrored here so the phone UI can look things
// up too. Search follows the desktop's Settings -> Tools choice (the same state
// file): the keyed service when a key is saved, the host's DuckDuckGo/Bing
// module otherwise; web_fetch opens a page and returns its text. Tools are sent
// unless the session's mode is "Chat only", matching the desktop's semantics.
const WEB_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web for recent events, facts or pages. Returns titles, URLs and snippets.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'What to search for.' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: 'Open a URL and return the page text; pages that block a plain fetch are rendered in the local browser instead. Use it after web_search to read a result.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'The page URL to open.' } },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_image',
      description: 'Search the web for real photos and images (places, people, products, landmarks, food). Returns image URLs with alt text and their source pages. Embed the chosen ones in your answer as ![short description](image url).',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'What the image should show.' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'gen_image',
      description: 'Generate an original image locally with ComfyUI (text-to-image, takes ~30-60s). Returns a /gen/ path; embed it as ![short description](/gen/file.png). Use only when no suitable web image exists or the person explicitly asks for a custom drawing.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Description of the image to generate; add style words (e.g. 摄影写实, watercolor).' },
          width: { type: 'number', description: 'Optional width 512-1280, default 1024.' },
          height: { type: 'number', description: 'Optional height 512-1280, default 1024.' },
        },
        required: ['prompt'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'parse_douyin',
      description: 'Parse a Douyin (抖音) video link or raw share text. Returns the video title, author, duration, cover image, a direct watermark-free video URL, and (by default) a transcript of the spoken audio (口播文案) via local speech recognition. Use it whenever the message contains a douyin.com / v.douyin.com / iesdouyin.com link.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The Douyin link, or the raw share text containing it.' },
          transcribe: { type: 'boolean', description: 'Also transcribe the spoken audio. Defaults to true; set false for metadata only (faster).' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'parse_xhs',
      description: 'Parse a Xiaohongshu (小红书) video note link or raw share text. Returns the note title, author, duration, cover image, a direct video URL, and (by default) a transcript of the spoken audio (口播文案) via local speech recognition. Use it whenever the message contains an xhslink.com or xiaohongshu.com link.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The Xiaohongshu link (xhslink.com short link or xiaohongshu.com page), or the raw share text containing it.' },
          transcribe: { type: 'boolean', description: 'Also transcribe the spoken audio. Defaults to true; set false for metadata only (faster).' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'parse_sph',
      description: 'Parse a WeChat Channels (微信视频号) video link or raw share text. Returns the post description, author, cover image, a direct video URL, and (by default) a transcript of the spoken audio (口播文案) via local speech recognition. Use it whenever the message contains a weixin.qq.com/sph link or a channels.weixin.qq.com link. Only public posts can be parsed.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The Channels link (weixin.qq.com/sph/… short link), or the raw share text containing it.' },
          transcribe: { type: 'boolean', description: 'Also transcribe the spoken audio. Defaults to true; set false for metadata only (faster).' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'remember',
      description: 'Save one durable fact about the user to long-term memory so future conversations can use it: name, job, city, device, preferences, ongoing projects, decisions, things they own or plan. One short sentence per call. Do not store trivia that only matters to this chat.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: 'The fact to remember, one short self-contained sentence.' } },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'recall',
      description: 'Search long-term memory for facts about the user stored in past conversations. Use it when the message refers to personal context ("like I said", "my …", "as usual") or when the answer depends on who the user is.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Keywords describing what to look up.' } },
        required: ['query'],
      },
    },
  },
];
const TOOL_HINT = 'You have web tools: call web_search for recent events or facts you are not sure of, and web_fetch to open a page. Mention the URLs you used. Search with short keyword queries (a few key terms), not full sentences — results are far better on keywords. Be frugal with tools: a simple factual question usually needs at most 1-2 searches. There is a hard budget of 12 tool calls per question; once it is spent you must write the answer, so plan your searches. Do not repeat a search that already ran; if results look weak, rephrase once, then answer from what you have. When you have enough evidence, stop searching and write the answer. Images: when the answer benefits from showing something real (a place, landmark, product, person, dish), call web_image and embed 1-3 of the results inline as ![short description](image url) next to the relevant paragraph — web images first, they are fast. Call gen_image only for original illustrations the web does not have, or when the person explicitly asks for a drawing; embed the returned /gen/ path the same way. Images enrich the answer, never replace it, and the text stays in the user language. Memory: you also have long-term memory across conversations. When the user states a durable fact about themselves (name, job, city, devices, preferences, ongoing projects, plans), call remember with one short self-contained sentence — do not ask first. When the message refers to personal context from an earlier conversation ("like I said", "my …", "as usual"), call recall with keywords before answering. Stored memories already relevant to the current question are injected into the system prompt; do not recall the same thing twice in one question.';
// Guards against language drift (English words leaking into Chinese sentences,
// e.g. "因电影 continued 吸引游客"). Applied to every completion, not just tool mode.
const LANGUAGE_HINT = 'Language: always reply in the same language the user writes in. When the answer is Chinese, write it in pure Chinese — do not sprinkle English words or phrases into the middle of Chinese sentences (write 吸引游客, not "吸引 continued 游客"), and use full-width Chinese punctuation (，。：；、？！（）and “ ”) rather than half-width , : ; ? ! ( ) and straight quotes. For well-known places use the standard Chinese name (e.g. 慕尼黑, 维也纳, 巴塞罗那), keeping the original spelling only when no common Chinese form exists. Keep brand/product names, quotations, URLs, file paths and code in their original form; translate or explain anything else instead of code-switching. 中文回答时普通名词一律用中文：个体户、厂长、承包制等不得写成 Individual户 之类的英中混杂，也不得插入孤立的乱码英文词（如 xfD）；拿不准的词用中文解释或换一种说法。';
const FETCH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// ---------------- built-in browser scraping ----------------
// Locate a generated HTML page inside a saved chat: the content of the last
// (or, with `p`, the last path-matching) completed write tool that produced it.
async function findHtmlToolContent(id, p) {
  const base = await hostUrl();
  if (!base) return null;
  const r = await fetch(base + '/api/chats/' + encodeURIComponent(id), { headers: { 'x-strata-client': 'strata-webui' } });
  if (!r.ok) return null;
  const j = await r.json();
  const inner = Array.isArray(j) ? j : (j.session || {});
  const msgs = Array.isArray(inner.messages) ? inner.messages : [];
  let found = null;
  for (const m of msgs) {
    for (const t of Array.isArray(m.tools) ? m.tools : []) {
      const a = (t && t.args) || {};
      if (t && t.name === 'write' && /\.html?$/i.test(String(a.file_path || '')) && typeof a.content === 'string') {
        if (!p || String(a.file_path || '').endsWith(p)) found = a.content;
      }
    }
  }
  return found;
}

// Same lookup for a full-document ```html fence inside a saved answer: the
// fence is the delivery channel when the model pastes the page instead of
// writing a file, and it must get the same viewer (toolbar + rasterizer) the
// write-tool pages get (2026-12-22). With `mid`, that message only; without,
// the last complete fence document in the chat.
async function findHtmlFenceContent(id, mid) {
  const base = await hostUrl();
  if (!base) return null;
  const r = await fetch(base + '/api/chats/' + encodeURIComponent(id), { headers: { 'x-strata-client': 'strata-webui' } });
  if (!r.ok) return null;
  const j = await r.json();
  const inner = Array.isArray(j) ? j : (j.session || {});
  const msgs = Array.isArray(inner.messages) ? inner.messages : [];
  const FENCE = /```[ \t]*html[ \t]*\r?\n([\s\S]*?)```/i;
  const isDoc = s => /^\s*<(?:!doctype\s+html|html[\s>])/i.test(s || '');
  const pick = m => {
    const c = m && typeof m.content === 'string' ? m.content : (Array.isArray(m && m.content)
      ? m.content.filter(p => p && p.type === 'text').map(p => p.text).join('\n') : '');
    for (const mt of c.matchAll(new RegExp(FENCE.source, 'gi'))) if (isDoc(mt[1])) return mt[1];
    return null;
  };
  if (mid) {
    const m = msgs.find(x => x && x.id === mid);
    return m ? pick(m) : null;
  }
  for (let i = msgs.length - 1; i >= 0; i--) { const c = pick(msgs[i]); if (c) return c; }
  return null;
}

// Standalone viewer for a generated HTML page: the page in a full-height
// same-origin iframe plus a toolbar whose button rasterizes the page through
// the server (phone screenshots of the inline iframe card never captured the
// inner page; this gives every device a reliable "save as long image").
function viewPage(content, shotUrl) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>HTML 页面</title>
<style>
  body{margin:0;background:#f9fafb;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
  #bar{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:10px;
    padding:8px 12px;background:#fff;border-bottom:1px solid #dee5ee}
  #bar button{flex:none;padding:6px 12px;border:1px solid #dee5ee;border-radius:8px;
    background:#fff;font-size:13px;cursor:pointer}
  #bar button:active{background:#f7f7f7}
  #bar span{color:#6f6f6f;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  iframe{display:block;width:100%;border:0;background:#fff}
</style></head><body>
<div id="bar"><button id="shot" type="button">保存为长图</button><span id="nm"></span></div>
<iframe id="f" sandbox="allow-scripts allow-popups allow-modals allow-same-origin"></iframe>
<script>
  // Escape every "<" as \\u003c so the closing-script tag sequence inside the
  // embedded page cannot terminate this script element early and leak the rest
  // as visible text (HTML parsing ignores JS comments, so even comments here
  // must not contain that sequence).
  var SRC = ${JSON.stringify(content).replace(/</g, '\\u003c')};
  var f = document.getElementById("f");
  f.srcdoc = SRC;
  // Grow the frame to the page's full height so the tab scrolls like a normal
  // page (system long screenshots work on it too).
  f.addEventListener("load", function () {
    try {
      var h = f.contentDocument && f.contentDocument.documentElement.scrollHeight;
      if (h) f.style.height = (h + 4) + "px";
    } catch (e) { }
  });
  document.getElementById("shot").onclick = function () {
    // Open the result tab synchronously (mobile popup blockers), then fill it.
    var w = window.open("", "_blank");
    fetch(${JSON.stringify(shotUrl)}).then(function (r) { return r.blob(); }).then(function (bl) {
      var u = URL.createObjectURL(bl);
      if (w) w.location.replace(u); else window.open(u, "_blank");
    }).catch(function () { if (w) w.close(); alert("截图失败，请重试"); });
  };
</script></body></html>`;
}

/** Rough token estimate: CJK ≈ 1 token/char, other scripts ≈ 1 token/4 chars.
 * Long base64 runs (inline data: URLs from image search) are counted ≈ 1
 * token/char: BPE splits base64 almost per character, and the old /4 estimate
 * undercounted a 188 KB data URL ~3x, so fitToContext believed an oversized
 * prompt fit and the engine 400'd with "request exceeds the context window"
 * (the 2026-12-21 mobile "empty answer" bug). */
const B64_RUN_RE = /[A-Za-z0-9+/]{40,}={0,2}/g;
function estTokens(s) {
  let b64 = 0;
  const rest = String(s).replace(B64_RUN_RE, m => { b64 += m.length; return ' '; });
  let cjk = 0, other = 0;
  for (const ch of rest) {
    const c = ch.codePointAt(0);
    if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) cjk++;
    else other++;
  }
  return cjk + Math.ceil(other / 4) + b64;
}

function estMsgTokens(m) {
  let n = 6;
  const c = m.content;
  if (typeof c === 'string') n += estTokens(c);
  else if (Array.isArray(c)) for (const p of c) n += (p && p.type === 'text') ? estTokens(p.text || '') : 1200;
  if (m.tool_calls) n += estTokens(JSON.stringify(m.tool_calls));
  return n;
}

/** Keep the prompt inside the engine's context window: first shrink old tool
 * results, then drop the oldest tool-call groups (assistant + its tool replies).
 * The engine never truncates and 400s on overflow, so long agent chats (many
 * web_fetch results) have to be compressed client-of-engine, here. */
const CONTEXT_BUDGET = 90000; // engine context is 131072; est runs ~10% under engine count, so this leaves headroom
const KEEP_RECENT = 12; // newest messages are sent verbatim
function fitToContext(msgs, budget = CONTEXT_BUDGET) {
  const total = () => msgs.reduce((n, m) => n + estMsgTokens(m), 0);
  const isGroupStart = m => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length;
  const groupCount = () => msgs.filter(isGroupStart).length;
  const cut = (s, n) => s.slice(0, n) + ' …[earlier content truncated]';
  // Cap old messages (everything older than KEEP_RECENT): tool results and prose.
  const shrink = (capTool, capText) => {
    for (let i = 0; i < Math.max(0, msgs.length - KEEP_RECENT); i++) {
      const m = msgs[i];
      const cap = m.role === 'tool' ? capTool : capText;
      if (typeof m.content === 'string') { if (m.content.length > cap) m.content = cut(m.content, cap); }
      else if (Array.isArray(m.content)) for (const p of m.content) if (p && p.type === 'text' && typeof p.text === 'string' && p.text.length > cap) p.text = cut(p.text, cap);
    }
  };
  // 1) cap old tool results and old prose
  shrink(1200, 2000);
  // 2) still over? drop the oldest tool-call groups (assistant + its tool replies), keeping the 2 newest.
  while (total() > budget && groupCount() > 2) {
    const start = msgs.findIndex(isGroupStart);
    if (start < 0) break;
    let end = start;
    while (end + 1 < msgs.length && msgs[end + 1].role === 'tool') end++;
    msgs.splice(start, end - start + 1);
  }
  // 3) still over (long prose history without tools)? cap old prose harder.
  if (total() > budget) shrink(500, 700);
  // 4) still over? Steps 1-3 only touch messages older than KEEP_RECENT, so a
  // short chat (< 12 messages) with one huge recent tool result (e.g. an inline
  // base64 image from web_image) slips through whole and the engine 400s on
  // overflow. Cap even the recent tool results — better a trimmed source than
  // no answer at all.
  if (total() > budget) {
    for (const m of msgs) {
      if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > 2000) m.content = cut(m.content, 2000);
    }
  }
  return msgs;
}

// Streams one chat completion, and when the model answers with tool calls runs
// them (server-side) and loops with the results appended, like the desktop's
// agent loop. Text deltas are forwarded unchanged; tool activity is sent to the
// browser as `data: {"tool":{...}}` events so the UI can show what happened.
async function streamStrata(req, res, body) {
  const s = await discoverStrata();
  if (!s) throw Object.assign(new Error('Strata engine not found'), { code: 503 });
  const headers = { 'content-type': 'application/json' };
  if (s.apiKey) headers.authorization = 'Bearer ' + s.apiKey;
  const out = { ...body };
  const word = effortWordFor(out.model, out.thinking);
  delete out.thinking;
  if (word) out.reasoning_effort = word;
  const useTools = out.mode !== 'chat' && out.tools !== false;
  delete out.mode;
  const messages = Array.isArray(out.messages) ? out.messages.map(m => ({ ...m })) : [];
  // Stored chats may still contain images the engine cannot decode (HEIC from
  // phones uploaded before the client-side conversion fix). Sanitize once per
  // request so one bad picture cannot 400 the whole conversation.
  await sanitizeImageParts(messages);
  // Ensure the shared hints are present on the system message (create one if
  // absent), without duplicating on re-runs. Handles string and multimodal-array
  // content. LANGUAGE_HINT applies to every completion; TOOL_HINT only in tool mode.
  // Document-style formatting guidance (data cards / dotted links), appended
  // to every completion so answers can use the webui's card component.
  const FORMAT_HINT = '排版风格（网页版文档风格）：正文链接一律用 markdown [标题](url) 形式，客户端会渲染为点线下划线链接，锚文本不要放裸网址。强调关键指标（评测分数、价格、排名等单个数字）时，用引用块做数据卡片，结构为：标题行、单独一行的纯数字、灰色说明行、可选「来源：机构名」行，例如：\n> Artificial Analysis Intelligence Index\n> 64.0\n> GPT-6.3 Astra 官方公布的 AA Intelligence Index v5.0.2 成绩\n> 来源：OpenAI\n每次回答至多 1-2 个卡片，普通叙述不要用卡片，卡片外正文保持普通段落/列表。';
  const appendSystemHint = hint => {
    const sys = messages.find(m => m.role === 'system');
    if (!sys) { messages.unshift({ role: 'system', content: hint }); return; }
    if (typeof sys.content === 'string') {
      if (!sys.content.includes(hint)) sys.content = (sys.content ? sys.content + '\n\n' : '') + hint;
    } else if (Array.isArray(sys.content)) {
      if (!sys.content.some(p => p && p.type === 'text' && String(p.text || '').includes(hint))) sys.content.push({ type: 'text', text: hint });
    }
  };
  if (useTools) {
    out.tools = WEB_TOOLS;
    appendSystemHint(TOOL_HINT);
  }
  appendSystemHint(LANGUAGE_HINT);
  appendSystemHint(FORMAT_HINT);
  // Cross-conversation memory: recall the few stored facts that look relevant
  // to the user's latest message and inject them, so even a brand-new chat
  // starts with the context the user already shared before. Cheap: memory.json
  // is tiny and scoring is pure token overlap. Only in tool mode, where the
  // model is told how to use recall/remember.
  if (useTools) {
    const lastUser = [...messages].reverse().find(m => m && m.role === 'user');
    if (lastUser) {
      const lt = typeof lastUser.content === 'string'
        ? lastUser.content
        : Array.isArray(lastUser.content)
          ? lastUser.content.filter(p => p && p.type === 'text').map(p => String(p.text || '')).join(' ')
          : '';
      const q = lt.replace(/\s+/g, ' ').trim().slice(0, 500);
      if (memTokens(q).length) {
        const hits = memRecall(q, 3);
        if (hits.length) {
          appendSystemHint('跨对话长期记忆（用户此前告诉过你的事实，与当前问题可能相关；不相关就忽略，不要向用户提及这段提示）：\n' +
            hits.map(h => '- ' + h.text).join('\n'));
        }
      }
    }
  }
  fitToContext(messages);
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store', 'x-accel-buffering': 'no',
  });
  const send = obj => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { } };
  let clientGone = false;
  req.on('close', () => { clientGone = true; });

  let forceFinal = false; // set when the round cap is hit: one more completion without tools to write the answer
  let noToolsRetry = false; // the forced-final round still tried to call tools: one retry with tools removed
  let totalToolCalls = 0;  // hard budget: once spent, no more tool rounds regardless of MAX_ROUNDS
  const MAX_ROUNDS = 10;
  const TOOL_CALL_BUDGET = 12;
  const RAW_CALL_RE = /^\s*(?:<tool_call|<\|?tool_call|<function=|functions\.|to=functions\.)/i;
  const startNoToolsRetry = () => {
    noToolsRetry = true;
    delete out.tools;
    delete out.tool_choice;
    messages.push({ role: 'user', content: 'You have enough material. Write the final answer now, in plain prose, citing the source URLs. Do not emit tool calls.' });
  };
  for (let round = 0; round <= MAX_ROUNDS + 2; round++) {
    fitToContext(messages); // earlier tool rounds grow the history; stay inside the window
    out.messages = messages;
    // Final round: keep the tool definitions so the chat template stays the
    // same, but forbid calls so the model must write the answer from what it
    // gathered. (Dropping tools entirely made it emit raw tool-call XML as
    // text instead of prose.)
    if (forceFinal && out.tools) out.tool_choice = 'none';
    let r = await fetch(s.url + '/v1/chat/completions', {
      method: 'POST', headers, body: JSON.stringify(out),
    });
    if ((!r.ok || !r.body) && forceFinal) {
      // Engine without tool_choice support: drop the tools and retry.
      delete out.tool_choice; delete out.tools;
      r = await fetch(s.url + '/v1/chat/completions', {
        method: 'POST', headers, body: JSON.stringify(out),
      });
    }
    if (!r.ok || !r.body) {
      const t = await r.text().catch(() => '');
      send({ error: `engine ${r.status}: ${t.slice(0, 300)}` });
      break;
    }
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let finish = null;
    let assistantText = '';
    const calls = [];          // { id, name, args } in call order
    const callAt = new Map();  // stream index -> call
    // On the forced-final round, hold the opening content deltas: the model
    // sometimes emits tool-call XML as plain text instead of prose, and that
    // junk must not reach the screen.
    let hold = [];
    let holdDecided = false;
    let rawSuspect = false;
    const flushHold = () => {
      for (const h of hold) { try { res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: h } }] })}\n\n`); } catch { } }
      hold = [];
    };
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const event = buf.slice(0, sep); buf = buf.slice(sep + 2);
          let forward = false;
          for (const line of event.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') { forward = true; continue; }
            let j; try { j = JSON.parse(payload); } catch { forward = true; continue; }
            const choice = j.choices && j.choices[0];
            const delta = choice && choice.delta;
            if (choice && choice.finish_reason) finish = choice.finish_reason;
            if (delta && Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                const i = tc.index || 0;
                let c = callAt.get(i);
                if (!c) { c = { id: tc.id || `call_${round}_${i}`, name: tc.function?.name || '', args: '' }; callAt.set(i, c); calls.push(c); }
                if (tc.id) c.id = tc.id;
                if (tc.function && tc.function.name) c.name = tc.function.name;
                if (tc.function && tc.function.arguments) c.args += tc.function.arguments;
              }
              continue; // tool-call deltas are executed here, not shown as text
            }
            if (delta && (delta.content || delta.reasoning_content)) {
              assistantText += delta.content || '';
              if (delta.content && forceFinal) {
                if (!holdDecided) {
                  hold.push(delta.content);
                  const lead = hold.join('').replace(/^\s+/, '');
                  if (lead.length >= 12) { holdDecided = true; rawSuspect = RAW_CALL_RE.test(lead); }
                }
                if (!holdDecided) { /* still deciding: keep buffered */ }
                else if (rawSuspect) { /* raw tool call: drop this round's text entirely */ }
                else if (hold.length) { flushHold(); forward = true; }
                else forward = true;
              } else forward = true;
            } else if (j.usage) forward = true;
          }
          if (forward && event.trim()) { try { res.write(event + '\n\n'); } catch { } }
        }
      }
    } catch { /* client gone */ }
    if (clientGone) break;
    if (forceFinal && !holdDecided && hold.length) {
      // stream ended while still holding: decide on whatever we managed to collect
      holdDecided = true;
      rawSuspect = RAW_CALL_RE.test(hold.join('').replace(/^\s+/, ''));
      if (!rawSuspect) flushHold(); else hold = [];
    }
    const wantsTools = useTools && finish === 'tool_calls' && calls.length > 0;
    if (!wantsTools) {
      // The round produced prose (or nothing). If the forced-final round
      // degenerated into a raw tool call, retry once with tools removed and a
      // nudge to write the answer, instead of showing junk or dying silently.
      if (forceFinal && rawSuspect) {
        if (!noToolsRetry) { startNoToolsRetry(); continue; }
        send({ tool: { state: 'error', name: '', args: {}, error: 'Gave up after the maximum tool rounds.' } });
      }
      break;
    }
    // Round cap or tool budget hit: give the model one last completion without
    // tools so it can write the answer from what it gathered instead of dying
    // mid-investigation or burning 40 searches on a simple question.
    if ((round === MAX_ROUNDS || totalToolCalls >= TOOL_CALL_BUDGET) && !forceFinal) { forceFinal = true; continue; }
    if (round > MAX_ROUNDS || forceFinal) {
      // Forced-final round still wants tools: retry once with no tool definitions.
      if (!noToolsRetry) { startNoToolsRetry(); continue; }
      send({ tool: { state: 'error', name: '', args: {}, error: 'Stopped after the maximum tool rounds.' } });
      break;
    }
    // Run the calls, tell the browser, and loop with the results appended.
    totalToolCalls += calls.length;
    messages.push({
      role: 'assistant', content: assistantText || null,
      tool_calls: calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } })),
    });
    for (const c of calls) {
      let args = {};
      try { args = JSON.parse(c.args || '{}'); } catch { }
      send({ tool: { id: c.id, name: c.name, state: 'running', args } });
      let result;
      try { result = await runTool(c.name, args); }
      catch (e) { result = { text: String(e && e.message || e), ui: { ...args, error: true } }; }
      send({ tool: { id: c.id, name: c.name, state: 'done', args, text: result.text, ...result.ui } });
      messages.push({ role: 'tool', tool_call_id: c.id, name: c.name, content: result.text });
    }
  }
  try { res.write('data: [DONE]\n\n'); res.end(); } catch { }
}

// ---------------- server ----------------

// Re-exports kept for compatibility: the implementations now live in lib/.
export { browserScrape } from './lib/browser.mjs';
export { runTool } from './lib/tools.mjs';
export { wikiSearchBest, queryTokens, keepRelevant, relevanceScore, wikiKeywords, wikiResults } from './lib/search.mjs';

// One table drives the /api/douyin, /api/xhs, /api/sph
// endpoints — they share the same request/response contract, only the parser,
// the transcript function and the not-found wording differ.
const VIDEO_APIS = {
  '/api/douyin': { parse: parseDouyin, transcribe: transcribeDouyin, miss: 'no douyin link found' },
  '/api/xhs': { parse: parseXhs, transcribe: transcribeXhs, miss: 'no xiaohongshu link found' },
  '/api/sph': { parse: parseSph, transcribe: transcribeSph, miss: 'no channels link found' },
};

const handler = async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  // Request log for /api/*: tells us whether phone requests arrive and where they stall.
  if (url.startsWith('/api/')) {
    const remote = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    console.log(`[req] ${req.method} ${url} <- ${remote}`);
  }

  try {
    if (req.method === 'GET' && url === '/api/backends') {
      json(res, 200, { backends: await getBackends(req.url.includes('force=1')), ips: lanAddresses(), port: PORT, tlsPort });
      return;
    }

    if (req.method === 'POST' && url === '/api/chat') {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const messages = Array.isArray(body.messages) ? body.messages : [];
      if (!body.model || !messages.length) return json(res, 400, { error: 'model and messages required' });
      const payload = {
        model: body.model,
        messages,
        stream: true,
        ...(body.temperature != null ? { temperature: body.temperature } : {}),
        ...(body.max_tokens != null ? { max_tokens: body.max_tokens } : {}),
        ...(body.thinking != null ? { thinking: body.thinking } : {}),
        ...(body.mode != null ? { mode: body.mode } : {}),
      };
      await streamStrata(req, res, payload);
      return;
    }

    // Local speech-to-text fallback: the phone/Android browsers often cannot
    // reach the vendor speech service behind Web Speech, so the client records
    // audio and POSTs it here; faster-whisper transcribes it on this machine.
    if (req.method === 'POST' && url === '/api/stt') {
      const body = await readBody(req);
      if (!body || body.length < 1000) return json(res, 400, { error: 'audio too small' });
      const ct = String(req.headers['content-type'] || '');
      const ext = ct.includes('wav') ? '.wav' : ct.includes('ogg') ? '.ogg' : '.webm';
      const tmp = path.join(os.tmpdir(), `stt-${Date.now()}-${process.pid}${ext}`);
      await fs.promises.writeFile(tmp, body);
      try {
        const r = await runStt(tmp, 'zh');
        json(res, 200, r);
      } catch (e) {
        json(res, 502, { error: String((e && e.message) || e) });
      } finally {
        fs.promises.unlink(tmp).catch(() => { });
      }
      return;
    }

    // HEIC/AVIF upload conversion. Phone galleries hand over HEIC, which Chrome
    // (desktop and Android) cannot decode: the chip/chat show a broken icon and
    // the vision model gets garbage. The client sniffs the magic bytes and POSTs
    // {b64} here; we answer with a downscaled JPEG dataUrl. 501 = no ffmpeg.
    if (req.method === 'POST' && url === '/api/img-convert') {
      const ff = findFfmpeg();
      if (!ff) return json(res, 501, { error: 'no ffmpeg on this machine' });
      let body;
      try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return json(res, 400, { error: 'bad json' }); }
      const b64 = typeof body.b64 === 'string' ? body.b64
        : (typeof body.dataUrl === 'string' ? String(body.dataUrl).split(',').pop() : null);
      if (!b64 || b64.length < 100) return json(res, 400, { error: 'b64 required' });
      try {
        const out = await convertToJpeg(b64);
        json(res, 200, { dataUrl: 'data:image/jpeg;base64,' + out, b64: out });
      } catch (e) {
        json(res, 422, { error: String((e && e.message) || e) });
      }
      return;
    }

    // Mode chip (Chat only / Ask first / Read only / Auto): the host tracks the
    // mode per session, so forward it there like the desktop app does.
    if (req.method === 'POST' && url === '/api/chat/mode') {
      const base = await hostUrl();
      if (!base) return json(res, 503, { error: 'Strata Desktop is not running (host not found).' });
      const body = await readBody(req);
      const token = await windowToken();
      const r0 = await fetch(base + '/api/chat/mode', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-strata-client': 'strata-webui', ...(token ? { 'x-strata-token': token } : {}) },
        body,
      });
      const text = await r0.text();
      res.writeHead(r0.status, { 'content-type': r0.headers.get('content-type') || 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(text);
      return;
    }

    // ---- shared chat store: the desktop app's chats, proxied ----
    if (url === '/api/chats' || url.startsWith('/api/chats/')) {
      const base = await hostUrl();
      if (!base) return json(res, 503, { error: 'Strata Desktop is not running (host not found).' });
      const headers = { 'x-strata-client': 'strata-webui' };
      if (req.headers['x-strata-base-rev']) headers['x-strata-base-rev'] = String(req.headers['x-strata-base-rev']);
      const token = req.method === 'GET' ? null : await windowToken();
      if (token) headers['x-strata-token'] = token;
      // DELETE without a base-rev would race the store's optimistic concurrency
      // (409 stale-rev). Fetch the chat's current revision first so deletes from
      // stale list rows still land.
      if (req.method === 'DELETE' && !headers['x-strata-base-rev'] && /^\/api\/chats\/[^/?#]+$/.test(url)) {
        try {
          const cur = await fetch(base + url, { headers: { 'x-strata-client': 'strata-webui' }, signal: AbortSignal.timeout(3000) });
          if (cur.ok) { const j = await cur.json().catch(() => null); if (j && j.rev) headers['x-strata-base-rev'] = String(j.rev); }
        } catch { /* let the host decide */ }
      }
      let body = ['PUT', 'POST'].includes(req.method) ? await readBody(req) : undefined;
      if (req.method === 'PUT' && body) {
        try {
          let j = JSON.parse(body.toString('utf8'));
          // Some clients wrap the session; normalize whichever shape carries messages.
          const inner = Array.isArray(j.messages) ? j : (j.session && Array.isArray(j.session.messages) ? j.session : null);
          if (inner) {
            const added = await ensurePhotos(inner, base);
            if (added) {
              body = Buffer.from(JSON.stringify(j), 'utf8');
              console.log(`[chats-put] registered ${added} inline image(s) as host uploads (photos mirror)`);
            }
          }
          console.log(`[chats-put] id=${j.id} msgs=${(inner?.messages || []).length} last=${(inner?.messages || []).slice(-1)[0]?.role || '-'} baseRev=${req.headers['x-strata-base-rev'] || '-'}`);
        } catch (e) { console.log('[chats-put] normalize failed: ' + (e && e.message ? e.message : e)); }
      }
      const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
      const send = (tk) => fetch(base + url + qs, {
        method: req.method, headers: tk ? { ...headers, 'x-strata-token': tk } : headers, body,
      });
      let r = await send(token);
      // 403 = stale token (the desktop restarted and minted a new one): rescan and retry once.
      if (r.status === 403 && token) {
        const fresh = await windowToken(true);
        if (fresh && fresh !== token) r = await send(fresh);
      }
      const text = await r.text();
      if (req.method === 'PUT') {
        try { const j = JSON.parse(text); console.log(`[chats-put] => rev=${j.rev} id=${j.id}`); } catch { }
      }
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(text);
      return;
    }

    if (url === '/api/events') {
      const base = await hostUrl();
      if (!base) return json(res, 503, { error: 'Strata Desktop is not running.' });
      const r = await fetch(base + '/api/events');
      if (!r.ok || !r.body) { res.writeHead(r.status, { 'content-type': 'text/plain' }); res.end(''); return; }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store', 'x-accel-buffering': 'no',
      });
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      req.on('close', () => { try { reader.cancel(); } catch { } });
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(dec.decode(value, { stream: true }));
        }
      } catch { /* client gone */ }
      try { res.end(); } catch { }
      return;
    }

    // Health/monitoring endpoint: process uptime plus Douyin parse stats
    // (recent failure rate over a rolling window of attempts) plus the
    // daily-data backup status (lib/backup.mjs).
    if (req.method === 'GET' && url === '/api/health') {
      json(res, 200, { ok: true, uptimeSec: Math.round(process.uptime()), port: PORT, tlsPort, douyin: douyinStats(), xhs: xhsStats(), sph: sphStats(), backup: backupStats() });
      return;
    }

    // Video parse endpoints (free, no key): /api/douyin, /api/xhs and /api/sph
    // share one contract — ?url=<link or raw share text> returns the parsed
    // note {title, author, cover, play, duration, ...}; &transcribe=1 also runs
    // the local speech recognition on the audio track and returns the spoken
    // transcript (口播文案), with failures reported as transcriptError. The chat
    // UI calls these for pasted links on all three platforms.
    const vApi = VIDEO_APIS[url];
    if (vApi && req.method === 'GET') {
      const q = new URLSearchParams((req.url || '').split('?')[1] || '');
      const target = (q.get('url') || '').trim();
      if (!target) return json(res, 400, { error: 'url required' });
      try {
        const r = await vApi.parse(target);
        if (!r) return json(res, 404, { error: vApi.miss });
        if (q.has('transcribe')) {
          try {
            r.transcript = await vApi.transcribe(r);
          } catch (e) {
            r.transcriptError = String((e && e.message) || e);
          }
        }
        json(res, 200, r);
      } catch (e) {
        json(res, 502, { error: String((e && e.message) || e) });
      }
      return;
    }

    // Remote images fetched through us: bypasses hotlink blocks and mixed-content issues.
    if (req.method === 'GET' && url === '/imgproxy') {
      const q = new URLSearchParams((req.url || '').split('?')[1] || '');
      const target = q.get('url') || '';
      if (!/^https?:\/\//i.test(target)) return json(res, 400, { error: 'bad url' });
      try {
        const r = await fetch(target, {
          redirect: 'follow', signal: AbortSignal.timeout(20000),
          headers: { 'user-agent': FETCH_UA, referer: new URL(target).origin + '/', 'accept': 'image/*,*/*;q=0.8' },
        });
        res.writeHead(r.status, {
          'content-type': r.headers.get('content-type') || 'image/jpeg',
          'cache-control': 'public, max-age=86400',
        });
        if (r.body) {
          const rd = r.body.getReader();
          for (;;) {
            const { done, value } = await rd.read();
            if (done) break;
            res.write(Buffer.from(value));
          }
        }
        res.end();
      } catch (e) {
        if (!res.headersSent) json(res, 502, { error: String(e.message || e) });
        else try { res.end(); } catch { }
      }
      return;
    }

    // Video bytes fetched through us (Douyin CDN): forwards Range so seeking
    // works, and sidesteps referer/cookie quirks that make some CDNs fail
    // inside <video>. Same streaming pattern as /imgproxy.
    if (req.method === 'GET' && url === '/vidproxy') {
      const q = new URLSearchParams((req.url || '').split('?')[1] || '');
      const target = q.get('url') || '';
      if (!/^https?:\/\//i.test(target)) return json(res, 400, { error: 'bad url' });
      try {
        // Follow redirects manually: the video CDN (openresty) applies
        // referer-based rules that flip between accepts and 403s, and the
        // most stable answer right now is no Referer at all, so none is sent.
        const mkHeaders = () => {
          const h = { 'user-agent': FETCH_UA };
          if (req.headers.range) h.range = req.headers.range;
          return h;
        };
        let hop = target, r = null;
        for (let i = 0; i < 5; i++) {
          r = await fetch(hop, { redirect: 'manual', signal: AbortSignal.timeout(30000), headers: mkHeaders() });
          if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
            hop = new URL(r.headers.get('location'), hop).href;
            continue;
          }
          break;
        }
        const out = {
          'content-type': r.headers.get('content-type') || 'video/mp4',
          'cache-control': 'private, max-age=3600',
          'accept-ranges': 'bytes',
        };
        const cl = r.headers.get('content-length'); if (cl) out['content-length'] = cl;
        const cr = r.headers.get('content-range'); if (cr) out['content-range'] = cr;
        res.writeHead(r.status, out);
        if (r.body) {
          const rd = r.body.getReader();
          for (;;) {
            const { done, value } = await rd.read();
            if (done) break;
            res.write(Buffer.from(value));
          }
        }
        res.end();
      } catch (e) {
        if (!res.headersSent) json(res, 502, { error: String(e.message || e) });
        else try { res.end(); } catch { }
      }
      return;
    }

    // Locally generated images (ComfyUI output copied into llm-webui/gen).
    if (req.method === 'GET' && url.startsWith('/gen/')) {
      const file = path.join(GEN_DIR, path.basename(url.slice(5)));
      if (file.startsWith(GEN_DIR) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        serveFile(res, file);
        return;
      }
      json(res, 404, { error: 'not found' });
      return;
    }

    // Self-signed CA cert download: the phone trusts it once (install as a
    // CA certificate), after which https is fully trusted and PWA install
    // prompts stop failing on cert errors.
    if (req.method === 'GET' && (url === '/server.crt' || url === '/ca.crt')) {
      if (fs.existsSync(TLS_CRT)) { serveFile(res, TLS_CRT); return; }
      json(res, 404, { error: 'no certificate yet' });
      return;
    }

    if (req.method === 'GET' && url === '/qr.svg') {
      const q = new URLSearchParams((req.url || '').split('?')[1] || '');
      const text = q.get('url') || `http://${lanAddresses()[0] || '127.0.0.1'}:${PORT}/`;
      const { qrSvg } = await import('file:///F:/Strata/host/server/qr-svg.mjs');
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
      res.end(qrSvg(text));
      return;
    }

    // Conversation export: full-page long image or PDF for sharing. The phone
    // fetches this and opens the blob in a tab; generation happens here in a
    // throwaway headless Chrome rendering the app in export mode.
    if (req.method === 'GET' && (url === '/export.png' || url === '/export.pdf')) {
      const q = new URLSearchParams((req.url || '').split('?')[1] || '');
      const id = q.get('id') || '';
      if (!id) return json(res, 400, { error: 'id required' });
      const fmt = url === '/export.pdf' ? 'pdf' : 'png';
      // Optional &msg=<index>: rasterize a single assistant answer (share of
      // one reply) instead of the whole conversation.
      const msg = q.get('msg');
      const extra = (msg != null && /^\d+$/.test(msg)) ? `&msg=${msg}` : '';
      try {
        const out = await exportCapture(`http://127.0.0.1:${PORT}/?export=${encodeURIComponent(id)}${extra}`, fmt);
        const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
        res.writeHead(200, {
          'content-type': out.type,
          'cache-control': 'no-store',
          'content-disposition': `inline; filename="strata-${stamp}.${out.ext}"`,
          'content-length': out.buf.length,
        });
        res.end(out.buf);
      } catch (e) {
        console.error('[export]', fmt, e && e.message);
        if (!res.headersSent) json(res, 502, { error: String((e && e.message) || e) });
        else try { res.end(); } catch { }
      }
      return;
    }

    // Standalone HTML page viewer + server-side rasterizer for generated pages
    // (opened from the chat preview's "新标签打开" button).
    if (req.method === 'GET' && (url === '/view.html' || url === '/raw.html')) {
      const q = new URLSearchParams((req.url || '').split('?')[1] || '');
      const id = q.get('id') || '';
      const p = q.get('p') || '';
      const mid = q.get('m') || '';
      if (!id) { json(res, 400, { error: 'id required' }); return; }
      let content = null;
      try { content = mid ? await findHtmlFenceContent(id, mid) : await findHtmlToolContent(id, p); } catch (e) { try { fs.appendFileSync(path.join(__dirname, '.view-err.log'), String(e && e.stack || e) + '\n'); } catch { } }
      if (content == null) { json(res, 404, { error: 'html page not found' }); return; }
      if (url === '/raw.html') {
        // Rasterizer handshake: signal readiness once the page has loaded.
        const doc = content + '<script>window.__EXPORT_READY__=false;addEventListener("load",function(){setTimeout(function(){window.__EXPORT_READY__=true;},300);});</scr' + 'ipt>';
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(doc);
        return;
      }
      const shotUrl = '/shot.png?' + new URLSearchParams(mid ? { id, m: mid } : { id, p }).toString();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(viewPage(content, shotUrl));
      return;
    }

    if (req.method === 'GET' && url === '/shot.png') {
      const q = new URLSearchParams((req.url || '').split('?')[1] || '');
      const id = q.get('id') || '';
      const p = q.get('p') || '';
      const mid = q.get('m') || '';
      if (!id) { json(res, 400, { error: 'id required' }); return; }
      try {
        const qs = mid ? `m=${encodeURIComponent(mid)}` : `p=${encodeURIComponent(p)}`;
        const out = await exportCapture(
          `http://127.0.0.1:${PORT}/raw.html?id=${encodeURIComponent(id)}&${qs}`, 'png');
        res.writeHead(200, {
          'content-type': out.type,
          'cache-control': 'no-store',
          'content-disposition': 'inline; filename="strata-page.png"',
          'content-length': out.buf.length,
        });
        res.end(out.buf);
      } catch (e) {
        console.error('[shot]', e && e.message);
        if (!res.headersSent) json(res, 502, { error: String((e && e.message) || e) });
        else try { res.end(); } catch { }
      }
      return;
    }

    // PWA manifest, UA-aware: "orientation": "portrait" is right for phones
    // but pins the installed app to portrait on tablets. Serve the lock only
    // to phone UAs; tablets/desktops get no lock so the standalone window
    // follows the screen rotation.
    if (req.method === 'GET' && url.split('?')[0] === '/manifest.webmanifest') {
      const ua = String(req.headers['user-agent'] || '');
      const phone = /iP(hone|od|ad)/i.test(ua) || (/Android/i.test(ua) && /Mobile/i.test(ua));
      const man = JSON.parse(fs.readFileSync(path.join(PUBLIC, 'manifest.webmanifest'), 'utf8'));
      if (!phone) delete man.orientation;
      res.writeHead(200, {
        'content-type': MIME['.webmanifest'],
        'cache-control': 'no-store',
        vary: 'user-agent',
      });
      res.end(JSON.stringify(man));
      return;
    }

    if (req.method === 'GET') {
      const rel = url === '/' ? '/index.html' : url;
      const file = path.normalize(path.join(PUBLIC, rel));
      if (file.startsWith(PUBLIC) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        serveFile(res, file);
        return;
      }
    }

    json(res, 404, { error: 'not found' });
  } catch (err) {
    console.error('[llm-webui]', err && err.message);
    if (!res.headersSent) json(res, err.code && err.code >= 400 ? err.code : 502, { error: String(err && err.message || err) });
    else try { res.end(); } catch { }
  }
};

const server = http.createServer(handler);

// --backup-now: run one backup pass and exit (no listening). Used for
// manual/scheduled runs outside the server process.
if (process.argv.includes('--backup-now')) {
  const s = backupChats();
  console.log('[backup-now] ' + JSON.stringify(s));
  process.exit(s.lastOk ? 0 : 1);
}

if (process.env.WEBUI_NO_LISTEN !== '1') server.listen(PORT, HOST);

// Pre-warm the STT worker shortly after boot so the first transcription
// doesn't pay the python-start + model-load cost. Idle worker is reaped later.
setTimeout(() => { try { sttSpawn(); } catch { /* fallback spawns on demand */ } }, 4000);

// Daily data backup (chats/memory/uploads): first pass 30 s after boot,
// then every 6 h; same-day reruns copy only changed files.
if (process.env.WEBUI_NO_LISTEN !== '1') scheduleBackup();

if (ensureTlsCert()) {
  try {
    const tlsServer = https.createServer({ key: fs.readFileSync(TLS_KEY), cert: fs.readFileSync(TLS_CRT) }, handler);
    tlsServer.on('error', (e) => console.warn('[llm-webui] https unavailable:', e.message));
    if (process.env.WEBUI_NO_LISTEN !== '1') tlsServer.listen(TLS_PORT, HOST, () => { tlsPort = TLS_PORT; });
  } catch (e) { console.warn('[llm-webui] https setup failed:', e.message); }
} else {
  console.warn('[llm-webui] no openssl found 閳?https (phone mic) disabled.');
}

setTimeout(() => {
  const ips = lanAddresses();
  console.log(`[llm-webui] serving on http://${HOST}:${PORT}`);
  if (tlsPort) console.log(`[llm-webui] https (phone mic): https://${ips[0] || '127.0.0.1'}:${tlsPort}/`);
  for (const ip of ips) console.log(`[llm-webui] phone: http://${ip}:${PORT}/`);
}, 300);

