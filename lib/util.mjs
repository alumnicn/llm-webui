// Shared tiny helpers used across the server modules. Kept dependency-free.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FETCH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const sleep = ms => new Promise(r => setTimeout(r, ms));

// Race a promise against a hard deadline. Used to cap tool stages that can
// otherwise stall for minutes: e.g. a hung page makes every CDP evaluate wait
// its full 20s timeout, and retry loops multiply that into a "frozen" tool.
export const withTimeout = (p, ms, msg = 'timed out') =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);

export const stripTags = html => String(html || '')
  .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();

export const MIME = {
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

export function serveFile(res, file) {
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

export async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

export function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

export function lanAddresses() {
  const out = [];
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const a of ifaces || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  return out;
}

// Rolling failure-rate tracker shared by the video parsers (douyin/xhs/sph):
// keeps the last 20 attempts, console.warns (10-min throttled) while the
// recent fail rate stays >= 50% over 5+ attempts, and exposes
// { recent, fails, failRate } for /api/health so breakage is never silent.
export function makeFailStats(tag, hint) {
  const recent = []; // { ok, ts } — newest last
  let lastWarn = 0;
  return {
    note(ok) {
      recent.push({ ok: !!ok, ts: Date.now() });
      if (recent.length > 20) recent.shift();
      const len = recent.length;
      const fails = recent.filter(r => !r.ok).length;
      if (len >= 5 && fails / len >= 0.5 && Date.now() - lastWarn > 10 * 60 * 1000) {
        lastWarn = Date.now();
        console.warn(`[${tag}] parse fail rate high: ${fails}/${len} recent attempts failed — ${hint}`);
      }
    },
    stats() {
      const len = recent.length;
      const fails = recent.filter(r => !r.ok).length;
      return { recent: len, fails, failRate: len ? Math.round((fails / len) * 100) / 100 : 0 };
    },
  };
}