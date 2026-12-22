async function wikiRaw(q, lang) {
  const u = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=5&format=json&utf8=1`;
  const r = await fetch(u, { headers: { 'user-agent': 'strata-webui/1.0' }, signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  return (j.query?.search || []).map(x => x.title);
}
const tests = [
  ['zh', '恐怖电影'],
  ['zh', '恐怖电影 旅游业'],
  ['zh', '恐怖电影 旅游业 欧洲'],
  ['zh', '惊悚片 欧洲'],
  ['en', 'horror film'],
  ['en', 'horror movie'],
  ['en', 'horror film europe'],
  ['en', 'horror sequel'],
];
for (const [lang, q] of tests) {
  const t = await wikiRaw(q, lang);
  console.log(`wiki(${lang}) "${q}" -> ${t.length ? t.join(' | ') : '(none)'}`);
}
process.exit(0);