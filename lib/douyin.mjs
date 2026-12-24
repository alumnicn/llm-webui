// ---- Douyin (抖音) video parsing: free, no API key ----
// Primary: the mobile share page (www.iesdouyin.com/share/video/<id>/) is
// server-rendered and carries title, author, duration, cover and play URL in
// its embedded JSON — a plain GET, no key, no JS rendering. Secondary: the
// tikwm.com public API (free tier), which still works for some URL shapes.
//
// Parse attempts are tracked over a rolling window so /api/health can report
// the recent failure rate, and the console warns once every 10 minutes while
// it stays high (>= 50% over the last 5+ attempts).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runStt } from './stt.mjs';
import { FETCH_UA } from './util.mjs';

const DY_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

// ---- parse-failure tracking (rolling window over recent attempts) ----
const dyRecent = []; // { ok, ts } — newest last
const DY_WINDOW = 20;
let dyLastWarn = 0;
function noteDouyin(ok) {
  dyRecent.push({ ok: !!ok, ts: Date.now() });
  if (dyRecent.length > DY_WINDOW) dyRecent.shift();
  const len = dyRecent.length;
  const fails = dyRecent.filter(r => !r.ok).length;
  if (len >= 5 && fails / len >= 0.5 && Date.now() - dyLastWarn > 10 * 60 * 1000) {
    dyLastWarn = Date.now();
    console.warn(`[douyin] parse fail rate high: ${fails}/${len} recent attempts failed — check the network or Douyin's page markup`);
  }
}
export function douyinStats() {
  const len = dyRecent.length;
  const fails = dyRecent.filter(r => !r.ok).length;
  return { recent: len, fails, failRate: len ? Math.round((fails / len) * 100) / 100 : 0 };
}

export async function parseDouyin(input) {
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
  // Decode \\uXXXX escapes (incl. \\u002F) and escaped slashes.
  const unesc = s => String(s).replace(/\\u([0-9a-fA-F]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\\//g, '/');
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
      if (dm && dm[1]) result.title = unesc(dm[1]).trim();
      if (nm && nm[1]) result.author = unesc(nm[1]).trim();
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
  if (result.source === 'share-page') { noteDouyin(true); return result; }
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
        noteDouyin(true);
        return result;
      }
    } catch { /* next candidate */ }
  }
  noteDouyin(!!(result.play || result.title));
  return result;
}

// ---- Douyin spoken-audio transcription (free, local) ----
// The watermark-free play URL's mp4 carries the speech track; faster-whisper
// decodes mp4 via PyAV, so no ffmpeg extraction step is needed. Transcripts
// are cached in memory per video id; the downloaded media is kept on disk so
// repeat calls cost nothing.
const DY_TR_CACHE = new Map(); // videoId -> {text, language}
export async function transcribeDouyin(r) {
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