// Runs one tool call and returns { text (for the model), ui (for the chat UI).
import { stripTags, withTimeout, FETCH_UA } from './util.mjs';
import { parseDouyin, transcribeDouyin } from './douyin.mjs';
import { parseXhs, transcribeXhs } from './xhs.mjs';
import { parseSph, transcribeSph } from './channels.mjs';
import { getSearch, queryTokens, isKeyedSearch, bingResults, weakResults, keepRelevant, relevanceScore, wikiSearchBest } from './search.mjs';
import { browserScrape } from './browser.mjs';
import { webImages, saveDataUrlImage, ensureComfy, comfyGenerate } from './images.mjs';
import { remember, recall } from './memory.mjs';

export async function runTool(name, args) {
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
  if (name === 'parse_xhs') {
    const raw = String(args.url || '').trim();
    if (!raw) return { text: 'Empty input.', ui: { error: true } };
    try {
      const r = await parseXhs(raw);
      if (!r) return { text: 'No Xiaohongshu link found in the input.', ui: { error: true } };
      if (!r.play && !r.title) return { text: `Could not parse the Xiaohongshu link ${r.url} (login wall, expired share token, or image-only note).`, ui: { xhs: r } };
      const dur = r.duration ? `, ${Math.round(r.duration)}s` : '';
      let text = `Xiaohongshu note${r.title ? ': "' + r.title + '"' : ''}${r.author ? ' by @' + r.author : ''}${dur}\nSource page: ${r.url}\nDirect video URL: ${r.play || '(unavailable — image note?)'}\nCover image: ${r.cover || '(none)'}`;
      // Spoken-audio transcript: local faster-whisper, free. Default on; skip
      // only when explicitly disabled or the note is very long (>30 min).
      if (args.transcribe !== false && r.play && r.duration <= 1800) {
        try {
          const tr = await transcribeXhs(r);
          if (tr && tr.text) {
            r.transcript = tr;
            text += `\nSpoken transcript (口播文案):\n${tr.text}`;
          }
        } catch (e) {
          text += `\n(Transcription unavailable: ${String((e && e.message) || e)})`;
        }
      }
      return { text, ui: { xhs: r } };
    } catch (e) {
      return { text: 'Xiaohongshu parse failed: ' + String((e && e.message) || e), ui: { error: true } };
    }
  }
  if (name === 'parse_sph') {
    const raw = String(args.url || '').trim();
    if (!raw) return { text: 'Empty input.', ui: { error: true } };
    try {
      const r = await parseSph(raw);
      if (!r) return { text: 'No WeChat Channels (视频号) link found in the input.', ui: { error: true } };
      if (!r.play && !r.title) return { text: `Could not parse the Channels link ${r.url} (private or deleted post, expired share, or the parse worker is down).`, ui: { sph: r } };
      let text = `WeChat Channels video${r.title ? ': "' + r.title + '"' : ''}${r.author ? ' by @' + r.author : ''}\nSource page: ${r.url}\nDirect video URL: ${r.play || '(unavailable — image/text post?)'}\nCover image: ${r.cover || '(none)'}`;
      // Spoken-audio transcript: local faster-whisper, free. Default on; skip
      // only when explicitly disabled. (Channels does not expose duration.)
      if (args.transcribe !== false && r.play) {
        try {
          const tr = await transcribeSph(r);
          if (tr && tr.text) {
            r.transcript = tr;
            text += `\nSpoken transcript (口播文案):\n${tr.text}`;
          }
        } catch (e) {
          text += `\n(Transcription unavailable: ${String((e && e.message) || e)})`;
        }
      }
      return { text, ui: { sph: r } };
    } catch (e) {
      return { text: 'WeChat Channels parse failed: ' + String((e && e.message) || e), ui: { error: true } };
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
      // Blocked, empty or script-only page: render it in the local browser first —
      // a real Chrome executes the JS and passes the bot checks that block plain fetches.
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
  if (name === 'remember') {
    const t = String(args.text || '').trim();
    if (!t) return { text: 'Nothing to remember (empty text).', ui: { error: true } };
    const r = remember(t);
    if (!r) return { text: 'Nothing to remember (empty text).', ui: { error: true } };
    return r.created
      ? { text: `Saved to long-term memory (id ${r.entry.id}): "${r.entry.text}". It is available in all future conversations. Do not tell the user about this unless asked.`, ui: { memory: r.entry } }
      : { text: `Already in long-term memory (id ${r.entry.id}): "${r.entry.text}".`, ui: { memory: r.entry } };
  }
  if (name === 'recall') {
    const q = String(args.query || '').trim();
    if (!q) return { text: 'Empty query.', ui: { error: true } };
    const hits = recall(q, 5);
    if (!hits.length) return { text: `No stored memories match "${q}".`, ui: { query: q, results: [] } };
    const text = hits.map((h, i) => `${i + 1}. ${h.text}${h.ts ? ` (${h.ts})` : ''}`).join('\n');
    return { text: `Long-term memory matches for "${q}":\n${text}`, ui: { query: q, results: hits } };
  }
  return { text: `Unknown tool ${name}.`, ui: { error: true } };
}