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
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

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
        const r = await fetch(base + '/api/chat/upload?sessionId=' + encodeURIComponent(String(session.id || '')) +
          '&name=' + encodeURIComponent(name), {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-strata-client': 'strata-webui' },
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

// ---------------- http helpers ----------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.crt': 'application/x-x509-ca-cert',
};

function serveFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(buf);
  });
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

// One-shot stt.py fallback. stdio goes to temp files instead of pipes so this
// works under the sandbox too. Resolves {text, language}.
function runSttOnce(file, lang) {
  return new Promise((resolve, reject) => {
    const py = process.env.STRATA_STT_PY || 'python';
    const outFile = file + '.out', errFile = file + '.err';
    const os_ = fs.openSync(outFile, 'w'), es = fs.openSync(errFile, 'w');
    const child = spawn(py, [path.join(__dirname, 'stt.py'), file, lang || 'zh'],
      { stdio: ['ignore', os_, es], windowsHide: true });
    child.on('error', (e) => { fs.closeSync(os_); fs.closeSync(es); reject(e); });
    child.on('close', (code) => {
      fs.closeSync(os_); fs.closeSync(es);
      fs.promises.readFile(outFile, 'utf8').then((out) => {
        const clean = () => { fs.promises.unlink(outFile).catch(() => { }); fs.promises.unlink(errFile).catch(() => { }); };
        if (code !== 0) {
          fs.promises.readFile(errFile, 'utf8')
            .then((err) => reject(new Error((err.split('\n').filter(Boolean).slice(-2).join(' ')) || `stt exit ${code}`)))
            .catch(() => reject(new Error(`stt exit ${code}`)))
            .finally(clean);
          return;
        }
        clean();
        try { resolve(JSON.parse(out)); } catch { reject(new Error('bad stt output: ' + out.slice(0, 200))); }
      });
    });
  });
}

// ---- Resident STT worker ----------------------------------------------------
// faster-whisper model load costs seconds and the GPU init more; keep one
// `python stt.py --serve` process alive and hand it jobs over stdin lines.
// Jobs are serialized (one GPU). Idle worker is killed after 15 min. If the
// worker misbehaves repeatedly we fall back to one-shot runSttOnce().
let sttWorker = null;   // {child, buf, waiting: [], errTail: []}
let sttFails = 0;
let sttQueue = Promise.resolve();
let sttIdleTimer = null;

function sttSpawn() {
  const py = process.env.STRATA_STT_PY || 'python';
  const child = spawn(py, [path.join(__dirname, 'stt.py'), '--serve'],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const w = { child, buf: '', waiting: [], errTail: [] };
  child.stdout.on('data', (d) => {
    w.buf += d.toString('utf8');
    let i;
    while ((i = w.buf.indexOf('\n')) >= 0) {
      const line = w.buf.slice(0, i);
      w.buf = w.buf.slice(i + 1);
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch (e) {
        const j = w.waiting.shift();
        if (j) j.fail(e);
        continue;
      }
      if (obj && obj.ready) continue; // startup handshake, not a job result
      const job = w.waiting.shift();
      if (job) job.resolve(obj);
    }
  });
  child.stderr.on('data', (d) => {
    w.errTail.push(d.toString('utf8'));
    if (w.errTail.length > 8) w.errTail.shift();
  });
  const die = (err) => {
    for (const job of w.waiting.splice(0)) job.fail(err);
    if (sttWorker === w) sttWorker = null;
  };
  child.on('error', (e) => { sttFails++; die(e); });
  child.on('close', () => die(new Error('stt worker exited')));
  return w;
}

function sttJob(file, lang) {
  return new Promise((resolve, reject) => {
    if (!sttWorker || sttWorker.child.exitCode !== null) sttWorker = sttSpawn();
    const w = sttWorker;
    const job = {
      resolve: (out) => {
        clearTimeout(timer);
        sttFails = 0;
        sttIdle();
        if (out && out.error) reject(new Error(out.error)); else resolve(out);
      },
      fail: (e) => {
        clearTimeout(timer);
        sttFails++;
        const tail = w.errTail.filter(Boolean).slice(-3).join(' ').trim();
        reject(new Error(tail ? `${e.message || e}: ${tail}` : (e.message || String(e))));
      },
    };
    const timer = setTimeout(() => {
      const ix = w.waiting.indexOf(job);
      if (ix >= 0) w.waiting.splice(ix, 1);
      try { w.child.kill(); } catch { /* already dead */ }
      if (sttWorker === w) sttWorker = null;
      reject(new Error('stt timeout (10 min)'));
    }, 600000);
    w.waiting.push(job);
    try {
      w.child.stdin.write(JSON.stringify({ file, lang: lang || 'zh' }) + '\n');
    } catch (e) {
      const ix = w.waiting.indexOf(job);
      if (ix >= 0) w.waiting.splice(ix, 1);
      clearTimeout(timer);
      reject(e);
    }
  });
}

function sttIdle() {
  clearTimeout(sttIdleTimer);
  sttIdleTimer = setTimeout(() => {
    try { sttWorker && sttWorker.child.kill(); } catch { /* already dead */ }
    sttWorker = null;
  }, 15 * 60 * 1000);
}

// Queue-serialized entry point used by the rest of the server.
function runStt(file, lang) {
  sttQueue = sttQueue.then(async () => {
    if (sttFails < 3) {
      try { return await sttJob(file, lang); } catch { /* fall through */ }
    }
    return runSttOnce(file, lang);
  });
  return sttQueue;
}

function lanAddresses() {
  const out = [];
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const a of ifaces || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  return out;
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
];
const TOOL_HINT = 'You have web tools: call web_search for recent events or facts you are not sure of, and web_fetch to open a page. Mention the URLs you used. Search with short keyword queries (a few key terms), not full sentences — results are far better on keywords. Be frugal with tools: a simple factual question usually needs at most 1-2 searches. There is a hard budget of 12 tool calls per question; once it is spent you must write the answer, so plan your searches. Do not repeat a search that already ran; if results look weak, rephrase once, then answer from what you have. When you have enough evidence, stop searching and write the answer. Images: when the answer benefits from showing something real (a place, landmark, product, person, dish), call web_image and embed 1-3 of the results inline as ![short description](image url) next to the relevant paragraph — web images first, they are fast. Call gen_image only for original illustrations the web does not have, or when the person explicitly asks for a drawing; embed the returned /gen/ path the same way. Images enrich the answer, never replace it, and the text stays in the user language.';
// Guards against language drift (English words leaking into Chinese sentences,
// e.g. "因电影 continued 吸引游客"). Applied to every completion, not just tool mode.
const LANGUAGE_HINT = 'Language: always reply in the same language the user writes in. When the answer is Chinese, write it in pure Chinese — do not sprinkle English words or phrases into the middle of Chinese sentences (write 吸引游客, not "吸引 continued 游客"), and use full-width Chinese punctuation (，。：；、？！（）and “ ”) rather than half-width , : ; ? ! ( ) and straight quotes. For well-known places use the standard Chinese name (e.g. 慕尼黑, 维也纳, 巴塞罗那), keeping the original spelling only when no common Chinese form exists. Keep brand/product names, quotations, URLs, file paths and code in their original form; translate or explain anything else instead of code-switching. 中文回答时普通名词一律用中文：个体户、厂长、承包制等不得写成 Individual户 之类的英中混杂，也不得插入孤立的乱码英文词（如 xfD）；拿不准的词用中文解释或换一种说法。';
const FETCH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// ---------------- built-in browser scraping ----------------
// When a plain fetch comes back blocked, empty or script-only, render the page in
// the same installed Chrome/Edge the desktop's built-in browser uses: launch it
// off-screen headed Chrome, talk raw CDP over the DevToolsActivePort websocket, wait for the page
// to settle, and return the rendered innerText. Zero extra dependencies 閳?Node
// >= 22 ships a global WebSocket. Same browser detection as the desktop host.
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Race a promise against a hard deadline. Used to cap tool stages that can
// otherwise stall for minutes: e.g. a hung page makes every CDP evaluate wait
// its full 20s timeout, and retry loops multiply that into a "frozen" tool.
const withTimeout = (p, ms, msg = 'timed out') =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);

async function findChromeExe() {
  try {
    const mod = await import(pathToFileURL('F:\\Strata\\host\\server\\agent\\browser-probe.mjs').href);
    const b = mod.findBrowser();
    if (b && b.found && b.path) return b.path;
  } catch { /* host bundle moved; fall back to fixed paths */ }
  const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
  for (const rel of ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe']) {
    for (const r of roots) { const p = path.join(r, rel); if (fs.existsSync(p)) return p; }
  }
  return null;
}

// Cloudflare's interstitial waits for a human click on the Turnstile checkbox. The
// widget is either inline in the page (a <label> next to the hidden
// cf-turnstile-response input) or inside a challenges.cloudflare.com iframe. Find
// it, click the checkbox, then wait for the real page to replace the challenge.
async function solveCloudflare(send, ctxByFrame) {
  const read = async (contextId, expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, ...(contextId ? { contextId } : {}) });
    const v = r.result && r.result.result && r.result.result.value;
    return v == null ? null : (typeof v === 'string' ? JSON.parse(v) : v);
  };
  let point = null;
  // 1. inline Turnstile widget: click the left edge of the widget box (the checkbox)
  for (let i = 0; i < 24 && !point; i++) {
    const v = await read(null, '(()=>{const w=document.querySelector(\'input[name="cf-turnstile-response"]\');if(!w)return null;let el=w;for(let k=0;k<5&&el.parentElement;k++){el=el.parentElement;const b=el.getBoundingClientRect();if(b.height>=30&&b.height<=140&&b.width>=100&&b.width<=420)return [b.x,b.y,b.width,b.height];}const b=w.getBoundingClientRect();return b.width>4?[b.x,b.y,b.width,b.height]:null;})()');
    if (v && v[2] > 20) point = [v[0] + Math.min(30, v[2] / 3), v[1] + v[3] / 2];
    else await sleep(500);
  }
  // 2. widget inside a Cloudflare iframe: click through the iframe's own context
  if (!point) {
    let rect = null;
    for (let i = 0; i < 24 && !rect; i++) {
      const v = await read(null, '(()=>{const f=document.querySelector(\'iframe[src*="challenges.cloudflare.com"]\');if(!f)return null;const b=f.getBoundingClientRect();return b.width>40&&b.height>20?[b.x,b.y,b.width,b.height]:null;})()');
      if (v) rect = v;
      else await sleep(500);
    }
    if (rect) {
      point = [rect[0] + 32, rect[1] + rect[3] / 2];
      for (const ctxId of ctxByFrame.values()) {
        const v = await read(ctxId, '(()=>{const el=document.querySelector("label, input[type=checkbox], .cb-x");if(!el)return null;const b=el.getBoundingClientRect();return b.width?[b.x,b.y,b.width,b.height]:null;})()');
        if (v) { point = [rect[0] + v[0] + 14, rect[1] + v[1] + v[3] / 2]; break; }
      }
    }
  }
  if (!point) return null;
  // Click, wait, and click once more if the first press did not take.
  for (let round = 0; round < 2; round++) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point[0], y: point[1] });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point[0], y: point[1], button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point[0], y: point[1], button: 'left', clickCount: 1 });
    for (let i = 0; i < 10; i++) {
      await sleep(1000);
      const o = await read(null, 'JSON.stringify({ title: document.title, url: location.href, text: (document.body && document.body.innerText) || "" })');
      if (o && String(o.text || '').trim().length > 200) return o;
    }
  }
  return null;
}

// Move the hidden (off-screen) window onto the visible desktop through the
// browser-level CDP endpoint. Cloudflare's managed challenge passes much more
// reliably once the window is genuinely visible, so this is the retry lever
// when an off-screen click failed to clear the interstitial.
async function bringWindowOnscreen(base, targetId) {
  const v = await (await fetch(base + '/json/version', { signal: AbortSignal.timeout(4000) })).json();
  if (!v.webSocketDebuggerUrl) return;
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error('browser ws error'));
    setTimeout(() => rej(new Error('browser ws timeout')), 5000);
  });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, res);
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('cdp timeout: ' + method)); } }, 5000);
  });
  try {
    const w = await send('Browser.getWindowForTarget', { targetId });
    const wid = w.result && w.result.windowId;
    if (wid != null) await send('Browser.setWindowBounds', { windowId: wid, bounds: { left: 120, top: 80, width: 1100, height: 780 } });
  } finally {
    try { ws.close(); } catch { }
  }
}

async function browserScrape(url, capMs = 50000) {
  // Hard cap on the whole scrape. The caller (web_fetch) also races this
  // promise as a backstop; the deadline checks below let the loops exit early
  // so cleanup() kills the browser promptly instead of minutes later.
  const end = Date.now() + capMs;
  const exe = await findChromeExe();
  if (!exe) throw new Error('no installed Chrome/Edge found for browser scraping');
  // Cloudflare fingerprints headless Chrome and stalls its managed challenge, so the
  // default is a real (off-screen) headed browser, which passes. STRATA_WEBUI_
  // BROWSER_HEADLESS=1 forces the old headless mode.
  const headed = process.env.STRATA_WEBUI_BROWSER_HEADLESS !== '1';
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-webui-scan-'));
  const proc = spawn(exe, [
    headed ? '--window-position=-32000,-32000' : '--headless=new',
    '--remote-debugging-port=0', '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-extensions',
    '--no-sandbox', '--mute-audio', '--lang=zh-CN', '--window-size=1280,800',
    '--disable-blink-features=AutomationControlled',
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  const cleanup = () => {
    try { proc.kill(); } catch { }
    setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { } }, 3000);
  };
  try {
    // 1. wait for the DevTools port file, 2. find the page target, 3. CDP-read the DOM
    const portFile = path.join(profile, 'DevToolsActivePort');
    let base = null;
    for (let i = 0; i < 150 && !base; i++) {
      if (Date.now() > end) throw new Error('browser scrape timed out: browser startup');
      await sleep(200);
      try {
        const [port, pth] = fs.readFileSync(portFile, 'utf8').split(/\r?\n/);
        if (/^\d{2,5}$/.test(port ?? '') && pth) base = `http://127.0.0.1:${port}`;
      } catch { }
    }
    if (!base) throw new Error('browser did not open its debug port');
    let target = null;
    for (let i = 0; i < 80 && !target; i++) {
      if (Date.now() > end) throw new Error('browser scrape timed out: no page target');
      await sleep(300);
      try {
        const list = await (await fetch(base + '/json/list', { signal: AbortSignal.timeout(3000) })).json();
        target = (list || []).find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      } catch { }
    }
    if (!target) throw new Error('no page target in browser');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.onopen = res;
      ws.onerror = () => rej(new Error('devtools websocket error'));
      setTimeout(() => rej(new Error('devtools websocket timeout')), 10000);
    });
    let seq = 0;
    const pending = new Map();
    const ctxByFrame = new Map();
    ws.onmessage = ev => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
      if (m.method === 'Runtime.executionContextCreated' && m.params.context) {
        const a = m.params.context.auxData;
        if (a && a.frameId) ctxByFrame.set(a.frameId, m.params.context.id);
      }
    };
    const send = (method, params = {}, timeoutMs = 20000) => new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, res);
      ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('CDP timeout: ' + method)); } }, timeoutMs);
    });
    try {
      await send('Page.enable');
      await send('Runtime.enable');
      // Present a plain-Chrome user agent: headless=new still advertises
      // "HeadlessChrome", which is exactly what makes Cloudflare challenge us.
      await send('Network.enable');
      await send('Network.setUserAgentOverride', {
        userAgent: FETCH_UA,
        acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
        userAgentMetadata: {
          brands: [{ brand: 'Google Chrome', version: '131' }, { brand: 'Chromium', version: '131' }],
          fullVersion: '131.0.6778.205',
          platform: 'Windows',
          platformVersion: '15.0.0',
          architecture: 'x86',
          bitness: '64',
          model: '',
          wow64: false,
        },
      });
      await send('Page.navigate', { url });
      let ready = false;
      for (let i = 0; i < 60; i++) {
        if (Date.now() > end) throw new Error('browser scrape timed out: page load');
        const r = await send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
        if (r.result && r.result.result && r.result.result.value === 'complete') { ready = true; break; }
        await sleep(500);
      }
      if (!ready) throw new Error('page never finished loading');
      // Read the DOM, then keep re-reading for a while: slow SPAs hydrate late and
      // Cloudflare-style interstitials auto-resolve and redirect after a few seconds.
      let out = { title: '', url: url, text: '' };
      for (let i = 0; i < 9; i++) {
        if (Date.now() > end) break;
        if (i) await sleep(1500);
        const r = await send('Runtime.evaluate', {
          expression: 'JSON.stringify({ title: document.title, url: location.href, text: (document.body && document.body.innerText) || "" })',
          returnByValue: true,
        });
        out = JSON.parse((r.result && r.result.result && r.result.result.value) || '{}');
        if (String(out.text || '').trim().length > 200) break;
      }
      // Cloudflare interstitials never clear on their own in a fresh automated
      // profile: the Turnstile widget renders a checkbox nobody clicks. Click it
      // and wait for the real page to replace the challenge.
      if (String(out.text || '').trim().length <= 200) {
        let solved = await withTimeout(solveCloudflare(send, ctxByFrame), 15000, 'cloudflare solve timed out').catch(() => null);
        // Off-screen windows score lower with Cloudflare. If the click failed,
        // show the window on the visible desktop for a moment and retry once.
        if (!solved && headed) {
          await bringWindowOnscreen(base, target.id).catch(() => { });
          await sleep(2000);
          // A fresh load with the challenge cookies already set often rolls a
          // different (passing) Cloudflare outcome than the first, stalled one.
          await send('Page.navigate', { url }).catch(() => { });
          for (let i = 0; i < 20; i++) {
            if (Date.now() > end) break;
            await sleep(1000);
            const r = await send('Runtime.evaluate', {
              expression: 'JSON.stringify({ title: document.title, url: location.href, text: (document.body && document.body.innerText) || "" })',
              returnByValue: true,
            });
            const o = JSON.parse((r.result && r.result.result && r.result.result.value) || '{}');
            if (o && String(o.text || '').trim().length > 200) { solved = o; break; }
          }
          if (!solved) solved = await withTimeout(solveCloudflare(send, ctxByFrame), 15000, 'cloudflare solve timed out').catch(() => null);
        }
        if (solved) out = solved;
      }
      return { title: String(out.title || ''), url: String(out.url || url), text: String(out.text || '') };
    } finally {
      try { ws.close(); } catch { }
    }
  } finally {
    cleanup();
  }
}

// ---------------- chat export: long image / PDF ----------------
// The phone wants to share a conversation as one picture or a PDF. System
// long-screenshots and print-to-PDF both mangle the app layout, so we render
// the web app in export mode (?export=<id>: light theme, no chrome, every
// message expanded, HTML previews grown to full height) in the installed
// Chrome and rasterize it here: full-page PNG via clip beyond the viewport,
// or paginated PDF via printToPDF. Same zero-dep raw-CDP machinery as
// browserScrape above.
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

async function exportCapture(pageUrl, fmt, capMs = 90000) {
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

// The desktop's Settings -> Tools -> Web search choice lives in the host state
// file (agentTools.search = { provider, key }). Read the same file here so both
// apps share one search channel: Exa / Perplexity / DeepSeek / Tavily / Brave
// when a key is saved for them, the keyless DuckDuckGo+Bing path otherwise.
// Tavily and Brave are webui-only additions the desktop UI may not list, so set
// them by editing this file directly: "search": { "provider": "tavily", "key": "tvly-..." }.
// Tavily has a genuinely free, no-card tier (~1000 credits/month) — use that one.
// Brave now requires a payment card even on its free plan (~$5 credits/month), so
// it is NOT truly free; prefer Tavily.
// Re-read per search so a change applies without restarting this server.
const STATE_FILE = path.join(process.env.STRATA_HOME || path.join(os.homedir(), '.strata'), 'data', 'state.json');

function desktopSearchConfig() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8').replace(/^\uFEFF/, ''); // the state file may carry a BOM
    const t = JSON.parse(raw)?.agentTools?.search;
    return t && typeof t === 'object' ? t : null;
  } catch { return null; }
}

// webui-local override: llm-webui/search-config.json = {"provider":"tavily","key":"tvly-..."}
// (or "brave"). Takes precedence over the desktop state file, which the desktop
// app may rewrite and in doing so drop providers its UI does not know (tavily/brave).
const WEBUI_SEARCH_FILE = path.join(__dirname, 'search-config.json');

function webuiSearchConfig() {
  try {
    const t = JSON.parse(fs.readFileSync(WEBUI_SEARCH_FILE, 'utf8'));
    return t && typeof t === 'object' && t.key ? t : null;
  } catch { return null; }
}

/** DeepSeek's own search: an Anthropic-compatible Messages call with the native web_search server tool 閳?the same call the harness provider makes. */
function createDeepSeekSearch(key) {
  return {
    id: 'deepseek-official',
    available: () => !!key,
    async search({ query }) {
      const r = await fetch('https://api.deepseek.com/anthropic/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json', 'x-api-key': key, authorization: 'Bearer ' + key,
          'anthropic-version': '2023-06-01', 'user-agent': 'strata-webui/1.0',
        },
        body: JSON.stringify({
          model: 'deepseek-v4-flash', max_tokens: 4096,
          messages: [{ role: 'user', content: [{ type: 'text', text: `Perform a web search for the query: ${query}` }] }],
          tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }],
        }),
        signal: AbortSignal.timeout(60000),
      });
      if (!r.ok) throw new Error(`DeepSeek search failed (HTTP ${r.status}). Check the key in desktop Settings -> Tools.`);
      const blocks = (await r.json()).content ?? [];
      const snippets = new Map();
      for (const b of blocks) if (b.type === 'text') for (const c of b.citations ?? []) if (c.url && c.cited_text && !snippets.has(c.url)) snippets.set(c.url, c.cited_text);
      const sources = []; const seen = new Set();
      for (const b of blocks) {
        if (b.type !== 'web_search_tool_result') continue;
        for (const item of b.content ?? []) {
          if (item.type !== 'web_search_result' || !item.url || seen.has(item.url)) continue;
          seen.add(item.url);
          sources.push({ url: item.url, ...(item.title ? { title: item.title } : {}), ...(snippets.get(item.url) ? { snippet: snippets.get(item.url) } : {}), ...(item.page_age ? { publishedAt: item.page_age } : {}) });
        }
      }
      if (!sources.length) throw new Error('DeepSeek returned no search results.');
      return { sources, truncated: false };
    },
  };
}

let searchImpl;  // keyless path: undefined = not tried, false = unavailable, else the DuckDuckGo object
let keyedImpl;   // keyed path: { provider, key, impl } cache; impl false when the module failed to load

/** Tavily — AI search API with a genuinely free tier (~1000 credits/month, no card). */
function createTavilySearch(key) {
  return {
    id: 'tavily',
    available: () => !!key,
    async search({ query, maxResults }) {
      const r = await fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key, 'user-agent': 'strata-webui/1.0' },
        body: JSON.stringify({ query, max_results: Math.min(Number(maxResults) || 6, 10), include_answer: false }),
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) throw new Error(`Tavily search failed (HTTP ${r.status}). Check the key in ~/.strata/data/state.json (agentTools.search).`);
      const j = await r.json();
      const sources = (j.results ?? []).map(x => ({
        url: x.url, ...(x.title ? { title: x.title } : {}),
        snippet: String(x.content || '').replace(/\s+/g, ' ').trim().slice(0, 300),
        ...(x.published_date ? { publishedAt: x.published_date } : {}),
      }));
      if (!sources.length) throw new Error('Tavily returned no search results.');
      return { sources, truncated: false };
    },
  };
}

/** Brave Search API — free plan: ~2000 queries/month at 1 request/second. */
function createBraveSearch(key) {
  return {
    id: 'brave',
    available: () => !!key,
    async search({ query, maxResults }) {
      const u = 'https://api.search.brave.com/res/v1/web/search?' + new URLSearchParams({ q: query, count: String(Math.min(Number(maxResults) || 6, 10)) });
      const r = await fetch(u, {
        headers: { 'x-subscription-token': key, accept: 'application/json', 'user-agent': 'strata-webui/1.0' },
        signal: AbortSignal.timeout(15000),
      });
      if (r.status === 429) throw new Error('Brave says too many searches (free plan is ~1/second). Wait a moment and retry.');
      if (!r.ok) throw new Error(`Brave search failed (HTTP ${r.status}). Check the key in ~/.strata/data/state.json (agentTools.search).`);
      const j = await r.json();
      const list = j.web?.results ?? j.results ?? [];
      const sources = list.map(x => ({
        url: x.url, ...(x.title ? { title: x.title } : {}),
        snippet: String(x.description || '').replace(/\s+/g, ' ').trim().slice(0, 300),
        ...(x.age || x.page_age ? { publishedAt: x.age || x.page_age } : {}),
      }));
      if (!sources.length) throw new Error('Brave returned no search results.');
      return { sources, truncated: false };
    },
  };
}

async function getSearch() {
  const cfg = webuiSearchConfig() || desktopSearchConfig();
  const provider = cfg && ['exa', 'perplexity', 'deepseek', 'tavily', 'brave'].includes(cfg.provider) && cfg.key ? cfg.provider : null;
  if (!provider) {
    if (searchImpl !== undefined) return searchImpl;
    try {
      const mod = await import('file:///F:/Strata/host/server/web-search-ddg.mjs');
      searchImpl = mod.createDuckDuckGoSearch();
    } catch {
      searchImpl = false;
    }
    return searchImpl;
  }
  if (keyedImpl && keyedImpl.provider === provider && keyedImpl.key === cfg.key) return keyedImpl.impl;
  let impl = false;
  try {
    if (provider === 'deepseek') impl = createDeepSeekSearch(cfg.key);
    else if (provider === 'tavily') impl = createTavilySearch(cfg.key);
    else if (provider === 'brave') impl = createBraveSearch(cfg.key);
    else {
      const mod = await import('file:///F:/Strata/host/server/web-search-keyed.mjs');
      impl = provider === 'exa' ? mod.createExaSearch({ key: cfg.key }) : mod.createPerplexitySearch({ key: cfg.key });
    }
  } catch { impl = false; }
  keyedImpl = { provider, key: cfg.key, impl };
  return impl;
}

/** True when the search object is one of the keyed services (their results do not need the Bing fallback). */
const isKeyedSearch = search => !!search && search.id !== undefined && search.id !== 'duckduckgo' && search.id !== 'builtin';

/** Direct Bing query (the host module only uses Bing when DuckDuckGo is blocked; here DDG can answer with weak matches). */
async function bingResults(query) {
  try {
    const mod = await import('file:///F:/Strata/host/server/web-search-bing.mjs');
    const url = mod.BING_URL + '?' + new URLSearchParams({ q: query, setlang: 'en' });
    const r = await fetch(url, {
      headers: { 'user-agent': FETCH_UA, 'accept-language': 'en-US,en;q=0.9' },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return [];
    return mod.parseBingResults(await r.text()).map(s => ({ title: s.title, url: s.url, snippet: s.snippet || '' }));
  } catch {
    return [];
  }
}

/** True when none of the results mention any meaningful query word 閳?DuckDuckGo matched loosely. */
function weakResults(results, query) {
  const tokens = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 3);
  if (!tokens.length) return results.length > 0;
  const hay = results.map(r => `${r.title} ${r.snippet} ${r.url}`.toLowerCase()).join(' ');
  // "any token matched" is too forgiving: one shared word (e.g. "hostel") keeps a
  // whole page of loose matches from triggering the Bing fallback. Require half.
  const matched = tokens.filter(t => hay.includes(t)).length;
  return matched < Math.max(1, Math.ceil(tokens.length / 2));
}

// ---- search relevance + Wikipedia (keyless) helpers ----
const SEARCH_STOPWORDS = new Set(
  'the a an and or but if then than that this these those of for on in to at by from with about into over under between among there here it its as is are was were be been being what which who whom whose how why when where does do did done would could should may might can will shall not no nor so too very just because until while also more most much many any all some'.split(' '));
const CJK_RE = /[\u2e80-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]/;

/** Meaningful query tokens: words of 2+ chars minus stopwords. For spaceless CJK
 * runs, 2-char grams are added so relevance matching still works (Chinese does not
 * separate words with spaces). */
function queryTokens(query) {
  const words = String(query).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 2 && !SEARCH_STOPWORDS.has(w));
  const set = new Set(words);
  for (const w of words) {
    if (CJK_RE.test(w) && w.length > 2) for (let i = 0; i + 2 <= w.length; i++) set.add(w.slice(i, i + 2));
  }
  return [...set];
}

const haystack = r => `${r.title || ''} ${r.snippet || ''} ${r.url || ''}`.toLowerCase();

/** How relevant a result is: title matches count more than body/url matches, so the
 * article actually about the query's subject outranks pages that merely mention it. */
function relevanceScore(r, tokens) {
  const title = (r.title || '').toLowerCase();
  const rest = `${r.snippet || ''} ${r.url || ''}`.toLowerCase();
  let n = 0;
  for (const t of tokens) {
    if (title.includes(t)) n += 3;
    else if (rest.includes(t)) n += 1;
  }
  return n;
}

/** Keep only results that mention at least one query token. Strips the search
 * engines' "trending feed" garbage — pages sharing no word with the query (e.g. Bing
 * answering a long-tail query with popular unrelated articles). */
const keepRelevant = (results, tokens) => (tokens.length ? results.filter(r => relevanceScore(r, tokens) > 0) : results);

/** Clean the query to keywords for Wikipedia's search (it is keyword-oriented and
 * chokes on full sentences). */
function wikiKeywords(query) {
  const words = String(query).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 2 && !SEARCH_STOPWORDS.has(w));
  return words.length ? words.join(' ') : String(query).trim();
}

/** Wikipedia prefers a descriptive User-Agent; its API rate-limits (429) generic
 * browser UAs harder. A short self-identifying UA gets through reliably. */
const WIKI_UA = 'strata-webui/1.0 (llm-webui web search; desktop assistant)';

/** Wikipedia full-text search — keyless, stable, and the most reliable source for
 * factual/encyclopedic questions. Returns [] on any failure so callers can ignore it.
 * Retries once after a brief backoff if Wikimedia rate-limits the burst. */
async function wikiResults(query, lang) {
  const u = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search`
    + `&srsearch=${encodeURIComponent(query)}&srlimit=4&format=json&utf8=1`;
  const get = async () => {
    const r = await fetch(u, { headers: { 'user-agent': WIKI_UA }, signal: AbortSignal.timeout(12000) });
    if (r.status === 429) {
      await new Promise(res => setTimeout(res, 700));
      const r2 = await fetch(u, { headers: { 'user-agent': WIKI_UA }, signal: AbortSignal.timeout(12000) });
      return r2.ok ? r2.json() : {};
    }
    return r.ok ? r.json() : {};
  };
  try {
    const j = await get();
    return (j.query?.search || []).map(x => ({
      title: x.title,
      url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(x.title).replace(/ /g, '_'))}`,
      snippet: String(x.snippet || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 220),
      source: 'wikipedia',
    }));
  } catch { return []; }
}

/** Wikipedia full-text search dilutes long queries (the subject gets buried under
 * common words like "tourism"/"movie"), so try several query lengths — the subject
 * words and the full keywords — in parallel, merge, dedupe by title. Relevance
 * ranking downstream surfaces the best. Any per-request failure degrades to []. */
async function wikiSearchBest(query) {
  const kw = wikiKeywords(query);
  const langs = CJK_RE.test(query) ? ['zh', 'en'] : ['en'];
  const words = kw.split(' ').filter(Boolean);
  const forms = [];
  const add = q => { q = String(q || '').trim(); if (q && !forms.includes(q)) forms.push(q); };
  add(words[0]);
  add(words.slice(0, 2).join(' '));
  add(kw);
  const jobs = [];
  for (const q of forms) for (const lang of langs) jobs.push(wikiResults(q, lang));
  const settled = await Promise.allSettled(jobs);
  const out = [];
  const seen = new Set();
  for (const s of settled) {
    if (s.status !== 'fulfilled') continue;
    for (const r of s.value) if (!seen.has(r.title)) { seen.add(r.title); out.push(r); }
  }
  return out;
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

const stripTags = html => String(html)
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"')
  .replace(/\s+/g, ' ').trim();

// ---------------- image tools: web image search + local ComfyUI generation ----------------
const COMFY_PORTS = [8189, 8188]; // 8189 = the ComfyUI the user embeds, 8188 = fallback we start ourselves
const COMFY_PY = 'F:\\ComfyUI\\standalone-env\\python.exe';
const COMFY_MAIN = 'F:\\ComfyUI\\ComfyUI\\main.py';
const COMFY_CWD = 'F:\\ComfyUI';
const GEN_DIR = path.join(__dirname, 'gen');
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
async function ensureComfy() {
  if (await comfyReady()) return true;
  if (!comfyProc || comfyProc.exitCode != null) {
    const { spawn } = await import('node:child_process');
    comfyProc = spawn(COMFY_PY, ['-s', COMFY_MAIN, '--port', '8188', '--disable-auto-launch'], {
      cwd: COMFY_CWD, detached: true, stdio: 'ignore', windowsHide: true,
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
async function comfyGenerate(prompt, width = 1024, height = 1024) {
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
async function commonsImages(query, limit = 5) {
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
async function saveDataUrlImage(dataUrl) {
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

async function webImages(query, limit = 6) {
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

/** Runs one tool call and returns { text (for the model), ui (for the chat UI). */
// ---- Douyin (抖音) video parsing: free, no API key ----
// Primary: the mobile share page (www.iesdouyin.com/share/video/<id>/) is
// server-rendered and carries title, author, duration, cover and play URL in
// its embedded JSON — a plain GET, no key, no JS rendering. Secondary: the
// tikwm.com public API (free tier), which still works for some URL shapes.
const DY_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
async function parseDouyin(input) {
  const text = String(input == null ? '' : input);
  const found = text.match(/https?:\/\/[^\s'"<>，。！？；：、）】」]+/gi) || [];
  const url = found.find(u => /douyin\.com/i.test(u));
  if (!url) return null;
  let finalUrl = url;
  const idOf = u => {
    const m = u.match(/\/video\/(\d+)/) || u.match(/\/share\/video\/(\d+)/) || u.match(/modal_id=(\d+)/) || u.match(/\/note\/(\d+)/) || u.match(/\/(\d{15,})/);
    return m ? m[1] : '';
  };
  let videoId = idOf(url);
  // Resolve v.douyin.com short links to the canonical page first.
  if (/v\.douyin\.com/i.test(url)) {
    try {
      const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'user-agent': DY_UA } });
      if (r.url) finalUrl = r.url;
    } catch { /* keep the short link */ }
  }
  if (!videoId) videoId = idOf(finalUrl);
  const result = { url: finalUrl, shortUrl: url, id: videoId, title: '', author: '', cover: '', play: '', music: '', duration: 0, source: 'none' };
  const unesc = s => String(s).replace(/\\u002F/gi, '/').replace(/\\\//g, '/');
  // Pull the first url_list entry of an object like "play_addr": {...,"url_list":["..."]}.
  const pickUrl = (html, key) => {
    const m = html.match(new RegExp('"' + key + '"\\s*:\\s*\\{[^]*?"url_list"\\s*:\\s*\\[\\s*"([^"]+)"'));
    return m ? unesc(m[1]) : '';
  };
  // 1) Share page scrape (free, reliable): any Douyin video URL maps to its
  // iesdouyin share page, which is server-rendered with the full item JSON.
  const shareUrl = videoId ? `https://www.iesdouyin.com/share/video/${videoId}/` : '';
  const pageCandidates = shareUrl && shareUrl !== finalUrl ? [shareUrl, finalUrl] : [finalUrl];
  for (const pageUrl of pageCandidates) {
    try {
      const r = await fetch(pageUrl, {
        redirect: 'follow', signal: AbortSignal.timeout(25000),
        headers: { 'user-agent': DY_UA, 'accept-language': 'zh-CN,zh;q=0.9' },
      });
      const html = await r.text();
      const dm = html.match(/"desc"\s*:\s*"([^"]*)"/);
      const nm = html.match(/"nickname"\s*:\s*"([^"]*)"/);
      const durm = html.match(/"duration"\s*:\s*(\d+)/);
      const play = pickUrl(html, 'play_addr');
      const cover = pickUrl(html, 'cover');
      if (!play && !dm) continue;
      if (dm && dm[1]) result.title = dm[1].trim();
      if (nm && nm[1]) result.author = nm[1].trim();
      if (durm) result.duration = Number(durm[1]) || 0;
      if (cover) result.cover = cover;
      if (play) {
        // "playwm" is the watermarked feed URL; the same path with "play" is
        // the watermark-free original.
        result.play = play.replace('/playwm/', '/play/');
      }
      result.source = 'share-page';
      if (result.play && result.title) break;
    } catch { /* try the next candidate */ }
  }
  if (result.source === 'share-page') return result;
  // 2) tikwm public API (free, no key): best-effort for URL shapes it accepts.
  for (const tryUrl of (shareUrl ? [shareUrl, finalUrl] : [finalUrl])) {
    try {
      const r = await fetch('https://www.tikwm.com/api/?url=' + encodeURIComponent(tryUrl) + '&hd=1', {
        signal: AbortSignal.timeout(25000), headers: { 'user-agent': FETCH_UA },
      });
      const j = await r.json();
      const d = j && j.data;
      if (j && j.code === 0 && d && (d.play || d.video)) {
        result.title = String(d.title || '').trim() || result.title;
        result.author = (d.author ? String(d.author.nickname || d.author.unique_id || '').trim() : '') || result.author;
        result.cover = d.cover || d.origin_cover || result.cover;
        result.play = d.play || d.video || result.play;
        result.music = d.music_url || '';
        result.duration = Number(d.duration) || result.duration;
        result.source = 'tikwm';
        if (!result.id) result.id = String(d.id || videoId || '');
        return result;
      }
    } catch { /* next candidate */ }
  }
  return result;
}

// ---- Douyin spoken-audio transcription (free, local) ----
// The watermark-free play URL's mp4 carries the speech track; faster-whisper
// decodes mp4 via PyAV, so no ffmpeg extraction step is needed. Transcripts
// are cached in memory per video id; the downloaded media is kept on disk so
// repeat calls cost nothing.
const DY_TR_CACHE = new Map(); // videoId -> {text, language}
async function transcribeDouyin(r) {
  const key = r.id || r.play;
  if (!key || !r.play) return null;
  const hit = DY_TR_CACHE.get(key);
  if (hit) return hit;
  let file = path.join(os.tmpdir(), `dyvid-${key.replace(/[^a-z0-9_-]/gi, '_')}.mp4`);
  if (!fs.existsSync(file)) {
    const resp = await fetch(r.play, { signal: AbortSignal.timeout(180000), headers: { 'user-agent': DY_UA } });
    if (!resp.ok) throw new Error(`download http ${resp.status}`);
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 10000) throw new Error('download too small');
    await fs.promises.writeFile(file, buf);
  }
  const out = await runStt(file, 'zh');
  const tr = { text: String((out && out.text) || '').trim(), language: String((out && out.language) || '') };
  DY_TR_CACHE.set(key, tr);
  return tr;
}

async function runTool(name, args) {
  if (name === 'parse_douyin') {
    const raw = String(args.url || '').trim();
    if (!raw) return { text: 'Empty input.', ui: { error: true } };
    try {
      const r = await parseDouyin(raw);
      if (!r) return { text: 'No Douyin link found in the input.', ui: { error: true } };
      if (!r.play && !r.title) return { text: `Could not parse the Douyin link ${r.url} (expired, region-locked, or blocked).`, ui: { douyin: r } };
      const dur = r.duration ? `, ${Math.round(r.duration)}s` : '';
      let text = `Douyin video${r.title ? ': "' + r.title + '"' : ''}${r.author ? ' by @' + r.author : ''}${dur}\nSource page: ${r.url}\nDirect video URL (watermark-free): ${r.play || '(unavailable)'}\nCover image: ${r.cover || '(none)'}`;
      // Spoken-audio transcript: local faster-whisper, free. Default on; skip
      // only when explicitly disabled or the video is very long (>30 min).
      if (args.transcribe !== false && r.play && r.duration <= 1800) {
        try {
          const tr = await transcribeDouyin(r);
          if (tr && tr.text) {
            r.transcript = tr;
            text += `\nSpoken transcript (口播文案):\n${tr.text}`;
          }
        } catch (e) {
          text += `\n(Transcription unavailable: ${String((e && e.message) || e)})`;
        }
      }
      return { text, ui: { douyin: r } };
    } catch (e) {
      return { text: 'Douyin parse failed: ' + String((e && e.message) || e), ui: { error: true } };
    }
  }
  if (name === 'web_search') {
    const query = String(args.query || '').trim();
    if (!query) return { text: 'Empty query.', ui: { query, error: true } };
    const tokens = queryTokens(query);
    try {
      // Run the configured web search and Wikipedia concurrently. Wikipedia is keyless
      // and the most reliable source for factual questions, so it always runs; web
      // results are filtered for relevance, then everything is merged, deduped, ranked.
      const [webSettled, wikiSettled] = await Promise.allSettled([
        (async () => {
          const search = await getSearch();
          if (!search) return [];
          const { sources } = await search.search({ query, maxResults: 6 });
          let web = sources.map(s => ({ title: s.title, url: s.url, snippet: s.snippet || '', source: 'web' }));
          // DuckDuckGo sometimes answers with loosely-matched pages; fall back to Bing (keyless path only).
          if (!isKeyedSearch(search) && weakResults(web, query)) {
            const bing = await bingResults(query);
            if (bing.length) web = bing.slice(0, 6).map(s => ({ ...s, source: 'web' }));
          }
          return web;
        })(),
        wikiSearchBest(query),
      ]);
      const web = webSettled.status === 'fulfilled' ? keepRelevant(webSettled.value, tokens) : [];
      const wiki = wikiSettled.status === 'fulfilled' ? keepRelevant(wikiSettled.value, tokens) : [];

      // Merge, dedupe by URL, rank by relevance.
      const seen = new Set();
      const merged = [];
      for (const r of [...web, ...wiki]) {
        const key = String(r.url || r.title || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '');
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push(r);
      }
      merged.sort((a, b) => relevanceScore(b, tokens) - relevanceScore(a, tokens));
      const results = merged.slice(0, 12);

      if (!results.length) {
        return {
          text: 'The search returned no relevant results. Try different keywords, or answer from your own knowledge and note that the web search was unhelpful.',
          ui: { query, results: [] },
        };
      }
      const text = results.map((r, i) => `${i + 1}. ${r.title}${r.source === 'wikipedia' ? ' [wikipedia]' : ''}\n   ${r.url}\n   ${r.snippet}`).join('\n');
      return { text, ui: { query, results } };
    } catch (e) {
      return { text: String(e.message || e), ui: { query, error: true } };
    }
  }
  if (name === 'web_fetch') {
    const url = String(args.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return { text: 'Not a URL.', ui: { url, error: true } };
    try {
      const r = await fetch(url, {
        redirect: 'follow', signal: AbortSignal.timeout(20000),
        headers: { 'user-agent': FETCH_UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      });
      const html = await r.text();
      const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() || url;
      const text = stripTags(html).slice(0, 6000);
      if (r.ok && text.length > 200) return { text, ui: { url, title } };
      // Blocked, empty or script-only page: render it in the local browser first 閳?      // a real Chrome executes the JS and passes the bot checks that block plain fetches.
      try {
        // Backstop race: even if an inner stage blocks past its own cap, the
        // browser stage never holds the tool longer than 55s; jina runs next.
        const bo = await withTimeout(browserScrape(url, 50000), 55000, 'browser scrape timed out');
        const bt = bo.text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
        if (bt.length > 200) return { text: bt.slice(0, 8000), ui: { url, title: bo.title || title, via: 'browser' } };
      } catch { /* fall through to the reader proxy below */ }
      // Still nothing: retry through the Jina reader proxy, which renders the page remotely.
      try {
        const jr = await fetch('https://r.jina.ai/' + url, { signal: AbortSignal.timeout(30000) });
        const jt = await jr.text();
        if (jr.ok && jt.length > 200) {
          const jTitle = /^Title:\s*(.+)$/m.exec(jt)?.[1]?.trim() || title;
          return { text: jt.slice(0, 8000), ui: { url, title: jTitle } };
        }
      } catch { /* fall through to the error below */ }
      return {
        text: `Could not read ${url} (HTTP ${r.status}${text.length ? ', page had no readable text' : ''}) even through the built-in browser or the reader proxy. Try another source or URL.`,
        ui: { url, title, error: true },
      };
    } catch (e) {
      return { text: `Could not open ${url}: ${e.message || e}`, ui: { url, error: true } };
    }
  }
  if (name === 'web_image') {
    const query = String(args.query || '').trim();
    if (!query) return { text: 'Empty query.', ui: { query, error: true } };
    try {
      const imgs = await webImages(query);
      if (!imgs.length) {
        return { text: `No web images found for "${query}". Try different keywords, or answer in text.`, ui: { query, images: [] } };
      }
      // Some image hosts answer with inline data: URLs (100+ KB of base64).
      // Left as-is they bloat every replay of this tool result and can blow the
      // engine context window on their own. Save them to gen/ and serve them
      // back as short /gen/ paths, like gen_image does; drop what cannot be saved.
      for (const im of imgs) {
        const u = String(im.url || '');
        if (!u.startsWith('data:')) continue;
        const local = await saveDataUrlImage(u);
        if (local) im.url = local; else im.skip = true;
      }
      const usable = imgs.filter(im => !im.skip);
      if (!usable.length) {
        return { text: `Image search for "${query}" only returned inline data URLs that could not be saved. Try different keywords, or answer in text.`, ui: { query, images: [], error: true } };
      }
      const text = usable.map((im, i) => `${i + 1}. ${im.alt || 'image'}\n   image: ${im.url}\n   page: ${im.source || ''}`).join('\n');
      return {
        text: `Embed the useful ones inline as ![short description](image url), near the relevant paragraph.\n${text}`.slice(0, 8000),
        ui: { query, images: usable },
      };
    } catch (e) {
      return { text: String(e.message || e), ui: { query, error: true } };
    }
  }
  if (name === 'gen_image') {
    const prompt = String(args.prompt || '').trim();
    if (!prompt) return { text: 'Empty prompt.', ui: { error: true } };
    try {
      if (!(await ensureComfy())) {
        return { text: 'ComfyUI did not start on this machine. Answer without the generated image and say so briefly.', ui: { prompt, error: true } };
      }
      const clamp = v => Math.min(1280, Math.max(512, Math.round(Number(v) || 1024)));
      const url = await comfyGenerate(prompt, clamp(args.width), clamp(args.height));
      return {
        text: `Local image generated with ComfyUI (Z-Image-Turbo). Embed it in your answer as ![${prompt.slice(0, 40)}](${url}) near the relevant text.`,
        ui: { prompt, image: url },
      };
    } catch (e) {
      return { text: `Local generation failed: ${e.message || e}. Fall back to a web image (web_image) or plain text.`, ui: { prompt, error: true } };
    }
  }
  return { text: `Unknown tool ${name}.`, ui: { error: true } };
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

export { browserScrape, runTool, wikiSearchBest, queryTokens, keepRelevant, relevanceScore, wikiKeywords, wikiResults };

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
      const r = await fetch(base + '/api/chat/mode', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-strata-client': 'strata-webui' },
        body,
      });
      const text = await r.text();
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(text);
      return;
    }

    // ---- shared chat store: the desktop app's chats, proxied ----
    if (url === '/api/chats' || url.startsWith('/api/chats/')) {
      const base = await hostUrl();
      if (!base) return json(res, 503, { error: 'Strata Desktop is not running (host not found).' });
      const headers = { 'x-strata-client': 'strata-webui' };
      if (req.headers['x-strata-base-rev']) headers['x-strata-base-rev'] = String(req.headers['x-strata-base-rev']);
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
      const r = await fetch(base + url + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''), {
        method: req.method, headers, body,
      });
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

    // Douyin video parse (free): ?url=<link or raw share text> -> {title, author,
    // cover, play, duration, ...}. The chat UI calls this for pasted Douyin links.
    if (req.method === 'GET' && url === '/api/douyin') {
      const q = new URLSearchParams((req.url || '').split('?')[1] || '');
      const target = (q.get('url') || '').trim();
      if (!target) return json(res, 400, { error: 'url required' });
      try {
        const r = await parseDouyin(target);
        if (!r) return json(res, 404, { error: 'no douyin link found' });
        // &transcribe=1 also runs the local speech recognition on the audio
        // track and returns the spoken transcript (口播文案).
        if (q.has('transcribe')) {
          try {
            r.transcript = await transcribeDouyin(r);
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
if (process.env.WEBUI_NO_LISTEN !== '1') server.listen(PORT, HOST);

// Pre-warm the STT worker shortly after boot so the first transcription
// doesn't pay the python-start + model-load cost. Idle worker is reaped later.
setTimeout(() => { try { sttSpawn(); } catch { /* fallback spawns on demand */ } }, 4000);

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

