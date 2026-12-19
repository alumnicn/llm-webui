// Diagnose search quality: run the keyless DDG search and the Bing fallback
// for representative queries and print what each actually returns.
const QUERIES = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['Hostel trilogy impact on tourism in Slovakia and Czech Republic',
     '人皮客栈 旅游业 捷克 斯洛伐克 影响'];

const FETCH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function ddg(query) {
  const mod = await import('file:///F:/Strata/host/server/web-search-ddg.mjs');
  const s = mod.createDuckDuckGoSearch();
  const { sources } = await s.search({ query, maxResults: 6 });
  return sources.map(x => ({ title: x.title, url: x.url, snippet: (x.snippet || '').slice(0, 90) }));
}
async function bing(query) {
  const mod = await import('file:///F:/Strata/host/server/web-search-bing.mjs');
  const url = mod.BING_URL + '?' + new URLSearchParams({ q: query, setlang: 'en' });
  const r = await fetch(url, { headers: { 'user-agent': FETCH_UA, 'accept-language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) return [{ title: `HTTP ${r.status}`, url: '', snippet: '' }];
  return mod.parseBingResults(await r.text()).map(s => ({ title: s.title, url: s.url, snippet: (s.snippet || '').slice(0, 90) }));
}

for (const q of QUERIES) {
  console.log('\n================ QUERY:', q, '================');
  for (const [name, fn] of [['DDG', ddg], ['BING', bing]]) {
    try {
      const t0 = Date.now();
      const res = await fn(q);
      console.log(`\n--- ${name} (${res.length} results, ${Date.now() - t0}ms) ---`);
      res.forEach((r, i) => console.log(`  ${i + 1}. ${r.title}\n     ${r.url}\n     ${r.snippet}`));
    } catch (e) {
      console.log(`\n--- ${name} FAILED: ${e.message} ---`);
    }
  }
}