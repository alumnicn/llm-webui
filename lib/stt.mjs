// Speech-to-text: faster-whisper via stt.py. A resident worker loads the model
// once and serves queued jobs over stdin/stdout JSON lines; falls back to a
// one-shot process when the worker misbehaves repeatedly.
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// One-shot stt.py fallback. stdio goes to temp files instead of pipes so this
// works under the sandbox too. Resolves {text, language}.
function runSttOnce(file, lang) {
  return new Promise((resolve, reject) => {
    const py = process.env.STRATA_STT_PY || 'python';
    const outFile = file + '.out', errFile = file + '.err';
    const os_ = fs.openSync(outFile, 'w'), es = fs.openSync(errFile, 'w');
    const child = spawn(py, [path.join(ROOT, 'stt.py'), file, lang || 'zh'],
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

export function sttSpawn() {
  const py = process.env.STRATA_STT_PY || 'python';
  const child = spawn(py, [path.join(ROOT, 'stt.py'), '--serve'],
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
export function runStt(file, lang) {
  sttQueue = sttQueue.then(async () => {
    if (sttFails < 3) {
      try { return await sttJob(file, lang); } catch { /* fall through */ }
    }
    return runSttOnce(file, lang);
  });
  return sttQueue;
}

// Shared spoken-audio pipeline for the video parsers (douyin/xhs/sph):
// downloads the first URL that yields a real file (a backup URL follows a
// failed/expired primary), caches transcripts per video id in `cache` (a
// per-platform Map), and keeps the media in the temp dir so repeat calls skip
// the download. Returns { text, language }, or null when there is nothing to
// transcribe.
export async function downloadAndTranscribe(cache, key, prefix, urls, ua) {
  const k = String(key || '');
  if (!k || !urls.some(Boolean)) return null;
  const hit = cache.get(k);
  if (hit) return hit;
  const file = path.join(os.tmpdir(), `${prefix}-${k.replace(/[^a-z0-9_-]/gi, '_')}.mp4`);
  if (!fs.existsSync(file)) {
    let ok = false;
    for (const src of urls) {
      if (!src) continue;
      try {
        const resp = await fetch(src, { signal: AbortSignal.timeout(180000), headers: { 'user-agent': ua } });
        if (!resp.ok) continue;
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length < 10000) continue;
        await fs.promises.writeFile(file, buf);
        ok = true;
        break;
      } catch { /* try the next URL */ }
    }
    if (!ok) throw new Error('video download failed (all URLs)');
  }
  const out = await runStt(file, 'zh');
  const tr = { text: String((out && out.text) || '').trim(), language: String((out && out.language) || '') };
  cache.set(k, tr);
  return tr;
}