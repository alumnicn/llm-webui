// Wire test for the keyed search providers (tavily/brave): with a bogus key the
// web branch fails gracefully and the keyless Wikipedia path still answers.
process.env.WEBUI_NO_LISTEN = '1';
const fs = await import('node:fs');
const cfgFile = new URL('./search-config.json', import.meta.url);
const write = o => fs.writeFileSync(cfgFile, JSON.stringify(o));

for (const provider of ['tavily', 'brave']) {
  write({ provider, key: 'bogus-key-test' });
  const m = await import('./server.mjs');
  const r = await m.runTool('web_search', { query: 'Eiffel Tower height' });
  console.log(`--- ${provider} (bogus key) ---`);
  console.log('error flag:', !!r.ui.error);
  console.log('results:', (r.ui.results || []).length);
  console.log('text head:', r.text.slice(0, 220).replace(/\n/g, ' '));
}
fs.rmSync(cfgFile, { force: true });
console.log('search-config.json removed; done.');
