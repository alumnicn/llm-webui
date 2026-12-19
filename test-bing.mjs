// Why does Bing return off-topic results? Dump the raw page and probe.
const FETCH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const mod = await import('file:///F:/Strata/host/server/web-search-bing.mjs');

async function probe(label, query, setlang) {
  const url = mod.BING_URL + '?' + new URLSearchParams({ q: query, ...(setlang ? { setlang } : {}) });
  const r = await fetch(url, { headers: { 'user-agent': FETCH_UA, 'accept-language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(15000) });
  const html = await r.text();
  const blocked = mod.bingLooksBlocked(r.status, html);
  const algoCount = (html.match(/class="[^"]*\bb_algo\b/g) || []).length;
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim().slice(0, 80);
  const hasQuery = html.toLowerCase().includes(query.toLowerCase().split(' ')[0]);
  console.log(`\n[${label}] q="${query}" setlang=${setlang || '-'}`);
  console.log(`  HTTP ${r.status}  htmlLen=${html.length}  b_algo=${algoCount}  blocked=${blocked}`);
  console.log(`  <title>=${titleTag}`);
  console.log(`  firstQueryWordPresent=${hasQuery}`);
  const res = mod.parseBingResults(html).slice(0, 4);
  res.forEach((x, i) => console.log(`  ${i + 1}. ${x.title}  ->  ${x.url}`));
}

await probe('known-answer', 'Eiffel Tower', 'en');
await probe('hostel-en', 'Hostel trilogy impact on tourism in Slovakia', 'en');
await probe('hostel-en-nolanguage', 'Hostel movie tourism Slovakia', '');
await probe('hostel-zh', '人皮客栈 旅游业 捷克', 'en');
await probe('hostel-zh-nolang', '人皮客栈 旅游业 捷克', '');