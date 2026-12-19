// Unit test the improved web_search directly (no model, no port needed).
process.env.WEBUI_NO_LISTEN = '1';
const { runTool } = await import('./server.mjs');

const queries = [
  '人皮客栈 旅游业 捷克 斯洛伐克 影响',
  'Hostel movie tourism Slovakia Czech impact',
  'Eiffel Tower height',
];
for (const q of queries) {
  console.log(`\n########## web_search: ${q}`);
  const t0 = Date.now();
  try {
    const out = await runTool('web_search', { query: q });
    console.log(`(${Date.now() - t0}ms) results=${(out.ui.results || []).length}`);
    console.log(out.text);
  } catch (e) {
    console.log('FAILED:', e.message);
  }
}
process.exit(0);