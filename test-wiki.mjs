// Test keyless sources that might beat the DDG/Bing scrapers: Wikipedia API.
const UA = 'strata-webui/1.0 (search quality test)';

async function wikiSearch(lang, query, n = 5) {
  const u = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=${n}&format=json&utf8=1`;
  const r = await fetch(u, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  return (j.query?.search || []).map(x => ({
    title: x.title,
    snippet: String(x.snippet).replace(/<[^>]+>/g, '').slice(0, 110),
    url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(x.title.replace(/ /g, '_'))}`,
  }));
}

const queries = [
  ['en', 'horror film trilogy production locations tourism'],
  ['en', 'tourism in europe film locations'],
  ['zh', '恐怖电影 旅游业'],
];
for (const [lang, q] of queries) {
  console.log(`\n=== WIKI(${lang}): ${q} ===`);
  try {
    const res = await wikiSearch(lang, q);
    if (!res.length) console.log('  (no results)');
    res.forEach((r, i) => console.log(`  ${i + 1}. ${r.title}\n     ${r.url}\n     ${r.snippet}`));
  } catch (e) { console.log('  FAILED:', e.message); }
}