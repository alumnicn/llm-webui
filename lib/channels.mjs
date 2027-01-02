// ---- WeChat Channels (微信视频号) video parsing: free, no API key ----
// A sph share link (weixin.qq.com/sph/<code>) redirects to a finder-preview
// page whose stream JS only executes inside the WeChat app — a plain fetch
// gets a ~2.6 KB shell with no video data (verified 2026-12-24). So parsing
// goes through wx.defou.ai, a public Cloudflare Worker that relays the
// two-step lookup (yuanbao parse result -> channels get_feed_info) and
// returns author, description, cover, and H.264/H.265 direct links served
// from finder.video.qq.com (plain mp4, no decryptor needed). Only the share
// URL leaves the machine. Public works only: private / fans-only / deleted
// posts return no video. The Worker is third-party: parse failures feed the
// same rolling-window health stats as the Douyin/XHS ones so breakage is
// visible in /api/health instead of silent.
import { downloadAndTranscribe } from './stt.mjs';
import { makeFailStats } from './util.mjs';

const SPH_WORKER = 'https://wx.defou.ai/api/fetch_video_profile';
const SPH_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.49';

// ---- parse-failure tracking (shared rolling-window tracker, see util.mjs) ----
const sphTrack = makeFailStats('sph', 'the parse worker may be down or the share link expired');
const noteSph = sphTrack.note;
export const sphStats = sphTrack.stats;

// Parse a WeChat Channels share link (weixin.qq.com/sph/…) or raw share text.
// Returns the same shape contract as parseXhs/parseDouyin so /api/sph and the
// chat UI treat all three platforms alike. Channels does not expose the
// duration in the worker response, so `duration` stays 0.
export async function parseSph(input) {
  const text = String(input == null ? '' : input);
  const found = text.match(/https?:\/\/[^\s'"<>，。！？；：、）】」]+/gi) || [];
  const url = found.find(u => /weixin\.qq\.com\/sph\/|channels\.weixin\.qq\.com/i.test(u));
  if (!url) return null;
  const result = {
    platform: 'channels', url, shortUrl: url,
    id: String((url.match(/sph\/([A-Za-z0-9]+)/i) || [])[1] || ''),
    title: '', author: '', cover: '', play: '', backup: '',
    duration: 0, source: 'none', likes: '',
  };
  try {
    const resp = await fetch(SPH_WORKER, {
      method: 'POST', signal: AbortSignal.timeout(25000),
      headers: { 'content-type': 'application/json', 'user-agent': SPH_UA },
      body: JSON.stringify({ url }),
    });
    if (!resp.ok) throw new Error('worker HTTP ' + resp.status);
    const j = await resp.json();
    const d = (j && j.data) || {};
    const f = d.feedInfo || {};
    const author = String((d.authorInfo && d.authorInfo.nickname) || '').trim();
    const title = String(f.description || '').trim();
    const h4 = String((f.h264VideoInfo && f.h264VideoInfo.videoUrl) || '');
    const h5 = String((f.h265VideoInfo && f.h265VideoInfo.videoUrl) || '');
    const any = String(f.videoUrl || '');
    // h264 first: widest browser support (same policy as the XHS parser).
    result.play = (h4 || any).replace(/^http:\/\//, 'https://');
    result.backup = h5.replace(/^http:\/\//, 'https://');
    result.author = author;
    result.title = title;
    result.cover = String(f.coverUrl || '').replace(/^http:\/\//, 'https://');
    result.likes = String(f.likeCountFmt || '').trim();
    if (result.play) result.source = 'worker';
    else if (Array.isArray(f.picInfo) && f.picInfo.length) result.source = 'images';
    else if (title || author) result.source = 'no-video'; // text/photo post or login wall
    noteSph(!!(result.play || title));
    return result;
  } catch (e) {
    noteSph(false);
    return {
      ...result, source: 'error',
      error: String((e && e.message) || e),
    };
  }
}

// ---- Channels spoken-audio transcription (free, local) ----
// Same approach as Douyin/XHS: the mp4 carries the speech track and
// faster-whisper decodes it via PyAV. Cached per sph id; the finder.video.qq.com
// link is token-signed and expires, so re-parsing happens on cache miss. The
// download + cache pipeline is shared (stt.mjs).
const SPH_TR_CACHE = new Map(); // sphId -> {text, language}
export function transcribeSph(r) {
  return downloadAndTranscribe(SPH_TR_CACHE, r.id || r.play, 'sphvid', [r.play, r.backup], SPH_UA);
}