process.env.WEBUI_NO_LISTEN = '1';
const m = await import('./server.mjs');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function rawFetch(q, lang, ua) {
  const u = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=4&format=json&utf8=1`;
  const r = await fetch(u, { headers: { 'user-agent': ua }, signal: AbortSignal.timeout(15000) });
  const body = await r.text();
  return { status: r.status, ok: r.ok, len: body.length, head: body.slice(0, 160) };
}

console.log('--- m.wikiResults("人皮客栈","zh") ---');
const res = await m.wikiResults('人皮客栈', 'zh');
console.log('count:', res.length, res.map(r => r.title).join(' | '));

console.log('\n--- raw fetch, browser UA ---');
console.log(JSON.stringify(await rawFetch('人皮客栈', 'zh', UA), null, 1));

console.log('\n--- raw fetch, simple UA ---');
console.log(JSON.stringify(await rawFetch('人皮客栈', 'zh', 'strata-webui/1.0'), null, 1));
process.exit(0);