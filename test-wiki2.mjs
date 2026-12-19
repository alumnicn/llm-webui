process.env.WEBUI_NO_LISTEN = '1';
const mod = await import('./server.mjs');
// re-implement the two helpers locally to inspect (they're not exported), then hit the API.
const STOP = new Set('the a an and or of for on in to at by from with about into what which how does do did with is are was were'.split(' '));
function wikiKeywords(query) {
  const words = String(query).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 2 && !STOP.has(w));
  return words.length ? words.join(' ') : String(query).trim();
}
async function wikiRaw(q, lang) {
  const u = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=5&format=json&utf8=1`;
  const r = await fetch(u, { headers: { 'user-agent': 'strata-webui/1.0' }, signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  return (j.query?.search || []).map(x => x.title);
}
for (const q of ['人皮客栈 旅游业 捷克 斯洛伐克 影响', '人皮客栈 捷克 旅游', 'Hostel movie tourism Slovakia Czech impact']) {
  const kw = wikiKeywords(q);
  const langs = /[\u4e00-\u9fff]/.test(q) ? ['zh', 'en'] : ['en'];
  console.log(`\nQ: ${q}\n  kw: ${kw}`);
  for (const lang of langs) {
    const titles = await wikiRaw(kw, lang);
    console.log(`  wiki(${lang}): ${titles.length ? titles.join(' | ') : '(none)'}`);
  }
}
process.exit(0);