// test-parsers.mjs — minimal offline regression tests for the free scrapers.
// No network: globalThis.fetch is replaced by a fixture responder, so these
// run anywhere (CI-less, zero deps). Covers the parts that break silently
// when Douyin/Xiaohongshu change their page markup:
//   - lib/xhs.mjs  extractStateJson (string-aware brace counting)
//   - lib/xhs.mjs  findNote (share-page + explore page shapes)
//   - lib/xhs.mjs  parseXhs  (URL extraction from messy share text, field
//                   mapping, http->https, h264 preference, duration ms->s)
//   - lib/douyin.mjs parseDouyin (share-page HTML scrape, playwm->play,
//                   \\u002F unescaping, id extraction)
//   - lib/channels.mjs parseSph (worker JSON mapping: h264 preference, id
//                   from sph code, private/deleted-post fallback)
//   - lib/twitter.mjs parseTwitter (fxtwitter field mapping + syndication
//                   fallback: highest-bitrate mp4 pick, ms->s duration)
//
// Run:  F:\Strata\node\node.exe test-parsers.mjs
let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  [' + extra + ']' : '')); }
}
function eq(name, got, want) { ok(name + ` (got ${JSON.stringify(got)})`, got === want, `want ${JSON.stringify(want)}`); }

// ---- fixture HTML ---------------------------------------------------------
// XHS share page. Tricky bits on purpose: a "}" and an escaped quote inside
// a string value, and a trailing "};" -style tail that breaks naive regexes.
const XHS_SHARE_HTML = `<html><head><title>x</title></head><body><script>
window.__INITIAL_STATE__={"noteData":{"data":{"noteData":{"noteId":"6adc6d3e000000002b00dd76","title":"vlog | \\u6b7b\\u53bb\\u7684\\u87f9","desc":"he said \\"hi }\\" ok","user":{"nickName":"\\u6e29\\u989c"},"imageList":[{"url":"http://sns.example/cover.jpg"}],"video":{"media":{"stream":{"h264":[{"masterUrl":"http://v.example/a.mp4?sign=abc"}],"h265":[{"masterUrl":"http://v.example/b.mp4"}]},"duration":182000}}}}},"feed":{"cursor":"}"},"extra":undefined};(function(){var x="};";})()</script></body></html>`;

// XHS explore page: note lives in note.noteDetailMap[<id>].note instead.
const XHS_EXPLORE_HTML = `<script>window.__INITIAL_STATE__={"note":{"noteDetailMap":{"69f00000000000001234abc5":{"note":{"noteId":"69f00000000000001234abc5","title":"explore note","user":{"nickName":"someone"},"video":{"media":{"stream":{"h265":[{"masterUrl":"http://v.example/c.mp4"}]},"duration":5000}}}}}}};</script>`;

// Douyin iesdouyin share page with \\u002F-escaped url and a watermarked URL.
const DY_SHARE_HTML = `<script>var _ROUTER_DATA={"itemList":[{"desc":"\\u6d4b\\u8bd5\\u89c6\\u9891","author":{"nickname":"\\u963f\\u4f1f"},"duration":45,"video":{"play_addr":{"url_list":["https:\\u002F\\u002Fv3.example.com\\u002Fplaywm\\u002Fabc.mp4"]},"cover":{"url_list":["https:\\u002F\\u002Fp.example.com\\u002Fcover.jpg"]}}}]};</script>`;

// ---- fixture fetch ---------------------------------------------------------
const realFetch = globalThis.fetch;
function mockFetch(map) {
  globalThis.fetch = async (url) => {
    const u = String(url);
    for (const [pat, body] of map) {
      if (u.includes(pat)) return { url: u, text: async () => body, json: async () => JSON.parse(body) };
    }
    throw new Error('unexpected fetch: ' + u);
  };
}

const { extractStateJson, findNote, parseXhs } = await import('./lib/xhs.mjs');
const { parseDouyin } = await import('./lib/douyin.mjs');
const { parseSph } = await import('./lib/channels.mjs');
// lib/twitter.mjs is local-only (gitignored for the public mirror); skip the
// twitter section when it's absent so this file still runs on GitHub.
const { existsSync } = await import('node:fs');
const hasTwitter = existsSync(new URL('./lib/twitter.mjs', import.meta.url));
let parseTwitter = null;
if (hasTwitter) ({ parseTwitter } = await import('./lib/twitter.mjs'));

// ---- 1. extractStateJson: brace counting through strings -------------------
console.log('extractStateJson');
{
  const s = extractStateJson(XHS_SHARE_HTML, '__INITIAL_STATE__=');
  ok('extracts a complete JSON object', !!s && s.startsWith('{') && s.endsWith('}'));
  let j = null;
  try { j = JSON.parse(s.replace(/undefined/g, 'null')); } catch (e) { ok('JSON.parse', false, e.message); }
  ok('JSON.parse succeeds despite "}" and escaped quotes inside strings', !!j);
  ok('stops exactly at the state object end (IIFE tail excluded)', !!s && s.endsWith('undefined}'), s ? '...' + s.slice(-12) : '');
  eq('no marker -> null', extractStateJson('<html>nothing</html>', '__INITIAL_STATE__='), null);
}

// ---- 2. findNote: both page shapes ----------------------------------------
console.log('findNote');
{
  const share = JSON.parse(extractStateJson(XHS_SHARE_HTML, '__INITIAL_STATE__=').replace(/undefined/g, 'null'));
  const n1 = findNote(share);
  ok('share-page shape (noteData.data.noteData)', !!n1 && n1.noteId === '6adc6d3e000000002b00dd76');
  const explore = JSON.parse(extractStateJson(XHS_EXPLORE_HTML, '__INITIAL_STATE__='));
  const n2 = findNote(explore);
  ok('explore shape (note.noteDetailMap[id].note)', !!n2 && n2.noteId === '69f00000000000001234abc5');
  eq('empty state -> null', findNote({}), null);
}

// ---- 3. parseXhs: URL extraction + field mapping ---------------------------
console.log('parseXhs');
{
  mockFetch([['xhslink.com', XHS_SHARE_HTML]]);
  const messy = '7.33 复制打开小红书~ vlog | 如何较为人道地杀一只螃蟹 http://xhslink.com/o/4GkhyzZ8ueH 复制此链接，打开【小红书】';
  const r = await parseXhs(messy);
  ok('finds the link inside Chinese share text', !!r);
  if (r) {
    eq('id', r.id, '6adc6d3e000000002b00dd76');
    eq('title (unicode escapes decoded)', r.title, 'vlog | 死去的蟹');
    eq('author', r.author, '温颜');
    eq('cover upgraded to https', r.cover, 'https://sns.example/cover.jpg');
    eq('play prefers h264 + https', r.play, 'https://v.example/a.mp4?sign=abc');
    eq('duration ms -> seconds', r.duration, 182);
    eq('source', r.source, 'share-page');
  }
  eq('no link -> null', await parseXhs('随便一段话，没有链接。'), null);
  mockFetch([['xiaohongshu.com', XHS_EXPLORE_HTML]]);
  const r2 = await parseXhs('https://www.xiaohongshu.com/explore/69f00000000000001234abc5');
  ok('explore page parses', !!r2 && r2.id === '69f00000000000001234abc5' && r2.play === 'https://v.example/c.mp4');
}

// ---- 4. parseDouyin: share-page scrape ------------------------------------
console.log('parseDouyin');
{
  mockFetch([['iesdouyin.com', DY_SHARE_HTML], ['douyin.com', DY_SHARE_HTML]]);
  const r = await parseDouyin('7.44 复制打开抖音，看看 https://v.douyin.com/abc123/ 复制此链接');
  // v.douyin.com short link resolution also goes through the mock (pattern
  // 'douyin.com' matches), returning the same HTML; the id then comes from
  // whatever URL shape the mock echoed. Assert the scrape fields only.
  ok('parses without throwing', !!r);
  if (r) {
    eq('title', r.title, '测试视频');
    eq('author', r.author, '阿伟');
    eq('duration', r.duration, 45);
    eq('watermark-free play URL (playwm->play, \\u002F decoded)', r.play, 'https://v3.example.com/play/abc.mp4');
    eq('cover URL', r.cover, 'https://p.example.com/cover.jpg');
  }
  // id extraction from a canonical video URL (mock returns nothing usable ->
  // still resolves the id before any fetch):
  const r2 = await parseDouyin('https://www.douyin.com/video/7123456789012345678');
  ok('canonical URL: id extracted even when page scrape fails', r2 && r2.id === '7123456789012345678', r2 && r2.id);
  eq('no link -> null', await parseDouyin('没有链接'), null);
}

// ---- 5. parseSph: worker JSON mapping ---------------------------------------
console.log('parseSph');
{
  // Worker response shaped like the real wx.defou.ai payload (trimmed).
  const SPH_OK = JSON.stringify({ data: {
    authorInfo: { nickname: '测试频道' },
    feedInfo: {
      description: ' 给甲方讲透SAP升级 ',
      coverUrl: 'http://finder.example/cover.jpg',
      videoUrl: 'https://finder.video.qq.com/251/x/stodownload?plain=1',
      h264VideoInfo: { videoUrl: 'https://finder.video.qq.com/251/x/stodownload?codec=h264' },
      h265VideoInfo: { videoUrl: 'https://finder.video.qq.com/251/x/stodownload?codec=h265' },
      likeCountFmt: '1.2万', mediaType: 4, picInfo: [],
    },
    errMsg: { type: 0 },
  } });
  const SPH_FAIL = JSON.stringify({ data: { authorInfo: {}, feedInfo: { picInfo: [] }, errMsg: { type: -1, errorMsg: 'not found' } } });
  const realFetchLocal = globalThis.fetch;
  globalThis.fetch = async (u, opts) => {
    if (!String(u).includes('wx.defou.ai')) throw new Error('unexpected fetch: ' + u);
    const body = JSON.parse((opts && opts.body) || '{}');
    const fixture = String(body.url).includes('FAIL') ? SPH_FAIL : SPH_OK;
    return { ok: true, status: 200, url: String(u), json: async () => JSON.parse(fixture) };
  };
  const messy = '看看这个视频号 6.66 复制打开微信 https://weixin.qq.com/sph/AbCdEf123 复制此链接';
  const r = await parseSph(messy);
  ok('finds the sph link inside Chinese share text', !!r);
  if (r) {
    eq('id from sph code', r.id, 'AbCdEf123');
    eq('title (description, trimmed)', r.title, '给甲方讲透SAP升级');
    eq('author', r.author, '测试频道');
    eq('cover upgraded to https', r.cover, 'https://finder.example/cover.jpg');
    eq('play prefers h264 over plain videoUrl', r.play, 'https://finder.video.qq.com/251/x/stodownload?codec=h264');
    eq('backup is h265', r.backup, 'https://finder.video.qq.com/251/x/stodownload?codec=h265');
    eq('source', r.source, 'worker');
    eq('likes', r.likes, '1.2万');
    eq('duration stays 0 (worker exposes none)', r.duration, 0);
  }
  const r2 = await parseSph('https://weixin.qq.com/sph/FAILx');
  ok('private/deleted post -> no play, no metadata (source none)', !!r2 && !r2.play && !r2.title && r2.source === 'none', r2 && r2.source);
  eq('no link -> null', await parseSph('随便一段话，没有链接。'), null);
  globalThis.fetch = realFetchLocal;
}

// ---- 6. parseTwitter: fxtwitter primary + syndication fallback --------------
console.log('parseTwitter');
if (parseTwitter) {
  // fxtwitter happy path.
  const FX_OK = JSON.stringify({ code: 200, tweet: {
    text: '测试推文视频 hello',
    author: { name: '测试君', screen_name: 'tester' },
    media: { all: [
      { type: 'photo', url: 'https://pbs.example/p.jpg' },
      { type: 'video', url: 'https://video.twimg.com/ext.mp4', thumbnail_url: 'https://pbs.example/t.jpg', duration: 31.4 },
    ] },
  } });
  mockFetch([['api.fxtwitter.com', FX_OK]]);
  const messy = '看看这个推 https://x.com/tester/status/1234567890123456789 复制此链接';
  const r = await parseTwitter(messy);
  ok('finds the x.com status link inside Chinese share text', !!r);
  if (r) {
    eq('id', r.id, '1234567890123456789');
    eq('title', r.title, '测试推文视频 hello');
    eq('author', r.author, '测试君');
    eq('play (mp4, ignores the photo)', r.play, 'https://video.twimg.com/ext.mp4');
    eq('cover', r.cover, 'https://pbs.example/t.jpg');
    eq('duration rounded to seconds', r.duration, 31);
    eq('source', r.source, 'fxtwitter');
  }
  eq('no link -> null', await parseTwitter('随便一段话，没有链接。'), null);

  // fxtwitter fails -> syndication fallback picks the highest-bitrate mp4.
  const SYN_OK = JSON.stringify({
    __typename: 'Tweet', text: '合成视频',
    user: { screen_name: 'bob' },
    video: {
      poster: 'https://synd.example/p.jpg', durationMillis: 12500,
      variants: [
        { type: 'application/x-mpegURL', src: 'https://synd.example/a.m3u8', bitrate: 2176000 },
        { type: 'video/mp4', src: 'https://synd.example/low.mp4', bitrate: 832000 },
        { type: 'video/mp4', src: 'https://synd.example/high.mp4', bitrate: 2176000 },
      ],
    },
  });
  globalThis.fetch = async (u) => {
    const s = String(u);
    if (s.includes('api.fxtwitter.com')) return { url: s, json: async () => ({ code: 404 }) };
    if (s.includes('cdn.syndication.twimg.com')) return { url: s, json: async () => JSON.parse(SYN_OK) };
    throw new Error('unexpected fetch: ' + s);
  };
  const r2 = await parseTwitter('https://twitter.com/bob/status/1500000000000000000');
  ok('syndication fallback parses', !!r2 && r2.source === 'syndication');
  if (r2) {
    eq('picks highest-bitrate mp4 (not the m3u8)', r2.play, 'https://synd.example/high.mp4');
    eq('author from screen_name', r2.author, '@bob');
    eq('duration ms -> seconds', r2.duration, 13);
    eq('url kept as given', new URL(r2.url).host, 'twitter.com');
  }
  globalThis.fetch = realFetch;
} else {
  console.log('parseTwitter: skipped (lib/twitter.mjs absent — public mirror)');
}

globalThis.fetch = realFetch;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);