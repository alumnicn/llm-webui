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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FETCH_UA } from './util.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE_FILE = path.join(process.env.STRATA_HOME || path.join(os.homedir(), '.strata'), 'data', 'state.json');

export function desktopSearchConfig() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8').replace(/^\uFEFF/, ''); // the state file may carry a BOM
    const t = JSON.parse(raw)?.agentTools?.search;
    return t && typeof t === 'object' ? t : null;
  } catch { return null; }
}

// webui-local override: llm-webui/search-config.json = {"provider":"tavily","key":"tvly-..."}
// (or "brave"). Takes precedence over the desktop state file, which the desktop
// app may rewrite and in doing so drop providers its UI does not know (tavily/brave).
const WEBUI_SEARCH_FILE = path.join(ROOT, 'search-config.json');

export function webuiSearchConfig() {
  try {
    const t = JSON.parse(fs.readFileSync(WEBUI_SEARCH_FILE, 'utf8'));
    return t && typeof t === 'object' && t.key ? t : null;
  } catch { return null; }
}

/** DeepSeek's own search: an Anthropic-compatible Messages call with the native web_search server tool — the same call the harness provider makes. */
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

export async function getSearch() {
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
export const isKeyedSearch = search => !!search && search.id !== undefined && search.id !== 'duckduckgo' && search.id !== 'builtin';

/** Direct Bing query (the host module only uses Bing when DuckDuckGo is blocked; here DDG can answer with weak matches). */
export async function bingResults(query) {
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

/** True when none of the results mention any meaningful query word — DuckDuckGo matched loosely. */
export function weakResults(results, query) {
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
export function queryTokens(query) {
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
export function relevanceScore(r, tokens) {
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
export const keepRelevant = (results, tokens) => (tokens.length ? results.filter(r => relevanceScore(r, tokens) > 0) : results);

/** Clean the query to keywords for Wikipedia's search (it is keyword-oriented and
 * chokes on full sentences). */
export function wikiKeywords(query) {
  const words = String(query).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 2 && !SEARCH_STOPWORDS.has(w));
  return words.length ? words.join(' ') : String(query).trim();
}

/** Wikipedia prefers a descriptive User-Agent; its API rate-limits (429) generic
 * browser UAs harder. A short self-identifying UA gets through reliably. */
const WIKI_UA = 'strata-webui/1.0 (llm-webui web search; desktop assistant)';

/** Wikipedia full-text search — keyless, stable, and the most reliable source for
 * factual/encyclopedic questions. Returns [] on any failure so callers can ignore it.
 * Retries once after a brief backoff if Wikimedia rate-limits the burst. */
export async function wikiResults(query, lang) {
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
export async function wikiSearchBest(query) {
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