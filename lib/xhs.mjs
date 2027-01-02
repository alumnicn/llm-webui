// ---- Xiaohongshu (小红书) video parsing: free, no API key ----
// An xhslink.com short link redirects to a xiaohongshu.com note page whose
// HTML carries the full note JSON in window.__INITIAL_STATE__ — including the
// title, author, cover and the video's playable mp4 URLs (signed masterUrl
// plus unsigned backupUrls). One GET with a mobile UA is enough; the xsec_token
// in the shared URL authorises the payload. Note shapes seen in the wild:
//   noteData.data.noteData            (share/app pages — the common case)
//   note.noteDetailMap[<id>].note     (desktop explore pages)
// Parse failures feed the same rolling-window health stats as the Douyin ones.
import { downloadAndTranscribe } from './stt.mjs';
import { makeFailStats } from './util.mjs';

const XHS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

// ---- parse-failure tracking (shared rolling-window tracker, see util.mjs) ----
const xhsTrack = makeFailStats('xhs', "check the network or Xiaohongshu's page markup");
const noteXhs = xhsTrack.note;
export const xhsStats = xhsTrack.stats;

// String-aware brace counter: pulls the first complete JSON object after the
// marker. A regex end-anchor is unreliable — the state contains `};` inside
// escaped strings. Exported for regression tests (test-parsers.mjs).
export function extractStateJson(html, marker) {
  const i = html.indexOf(marker);
  if (i < 0) return null;
  const start = html.indexOf('{', i);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let q = start; q < html.length; q++) {
    const ch = html[q];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return html.slice(start, q + 1); }
  }
  return null;
}

// Locate the note object in either known page shape; returns null when the
// page carries no usable note (login wall, image-only page, error page).
// Exported for regression tests (test-parsers.mjs).
export function findNote(state) {
  const a = state && state.noteData && state.noteData.data && state.noteData.data.noteData;
  if (a && (a.type || a.title !== undefined || a.video)) return a;
  const map = state && state.note && state.note.noteDetailMap;
  if (map && typeof map === 'object') {
    for (const v of Object.values(map)) {
      const n = v && v.note;
      if (n && (n.type || n.video)) return n;
    }
  }
  return null;
}

export async function parseXhs(input) {
  const text = String(input == null ? '' : input);
  const found = text.match(/https?:\/\/[^\s'"<>，。！？；：、）】」]+/gi) || [];
  const url = found.find(u => /xhslink\.com|xiaohongshu\.com/i.test(u));
  if (!url) return null;
  let finalUrl = url;
  try {
    const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20000), headers: { 'user-agent': XHS_UA, 'accept-language': 'zh-CN,zh;q=0.9' } });
    if (r.url) finalUrl = r.url;
    const html = await r.text();
    const state = extractStateJson(html, '__INITIAL_STATE__=');
    const note = state ? findNote(JSON.parse(state.replace(/undefined/g, 'null'))) : null;
    const result = {
      platform: 'xiaohongshu', url: finalUrl, shortUrl: url,
      id: '', title: '', author: '', cover: '', play: '', backup: '',
      duration: 0, source: 'none',
    };
    if (note) {
      result.id = String(note.noteId || note.id || (finalUrl.match(/\/(?:item|explore)\/([0-9a-f]{18,})/) || [])[1] || '');
      result.title = String(note.title || '').trim();
      result.author = String((note.user && (note.user.nickName || note.user.nickname || note.user.name)) || '').trim();
      const imgs = Array.isArray(note.imageList) ? note.imageList : [];
      result.cover = String((note.cover && note.cover.url) || (imgs[0] && imgs[0].url) || '').replace(/^http:\/\//, 'https://');
      const v = note.video;
      if (v) {
        const stream = (v.media && v.media.stream) || {};
        // h264 first: widest device support; backupUrls are unsigned (no
        // expiring sign=) and served fine without a referer.
        const h = (stream.h264 && stream.h264[0]) || (stream.h265 && stream.h265[0]) || null;
        if (h) {
          result.play = String(h.masterUrl || '').replace(/^http:\/\//, 'https://');
          result.backup = String((h.backupUrls && h.backupUrls[0]) || '').replace(/^http:\/\//, 'https://');
          const ms = Number(h.duration || h.videoDuration || (v.media && v.media.duration) || v.duration) || 0;
          result.duration = ms > 0 ? Math.round(ms / 1000) : 0;
        }
      }
      if (result.play || result.title) result.source = 'share-page';
      noteXhs(!!(result.play || result.title));
      return result;
    }
    // No note in the state: could be a login wall or an expired share token.
    noteXhs(false);
    return result;
  } catch (e) {
    noteXhs(false);
    return {
      platform: 'xiaohongshu', url: finalUrl, shortUrl: url, id: '',
      title: '', author: '', cover: '', play: '', backup: '', duration: 0,
      source: 'error', error: String((e && e.message) || e),
    };
  }
}

// ---- Xiaohongshu spoken-audio transcription (free, local) ----
// Same approach as Douyin: the mp4 carries the speech track and faster-whisper
// decodes it via PyAV. Tries the signed masterUrl first, then the unsigned
// backup; the download + cache pipeline is shared (stt.mjs), cached per note id.
const XHS_TR_CACHE = new Map(); // noteId -> {text, language}
export function transcribeXhs(r) {
  return downloadAndTranscribe(XHS_TR_CACHE, r.id || r.play, 'xhsvid', [r.play, r.backup], XHS_UA);
}