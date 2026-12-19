const res = await fetch('http://127.0.0.1:18000/api/chat', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'qwen4-35b-a3b-ud-q4_k_xl', thinking: 'high', mode: 'auto', messages: [{ role: 'user', content: '联网搜索：2025年NBA总冠军是哪支球队？FMVP是谁？列出来源。' }] }),
});
const reader = res.body.getReader();
const dec = new TextDecoder();
let buf = '', finalText = '', tools = [];
const t0 = Date.now();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += dec.decode(value, { stream: true });
  let sep;
  while ((sep = buf.indexOf('\n\n')) >= 0) {
    const ev = buf.slice(0, sep); buf = buf.slice(sep + 2);
    for (const line of ev.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const p = line.slice(5).trim();
      if (p === '[DONE]') continue;
      let j; try { j = JSON.parse(p); } catch { continue; }
      if (j.tool) { tools.push(j.tool); console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] TOOL ${j.tool.state} ${j.tool.name || ''} ${JSON.stringify(j.tool.args).slice(0, 60)}${j.tool.error ? ' ERR:' + j.tool.error : ''}`); }
      else if (j.error) console.log('ERR', j.error);
      else {
        const d = j.choices && j.choices[0] && j.choices[0].delta;
        if (d && d.content) finalText += d.content;
      }
    }
  }
}
console.log('--- tools:', tools.length, '| final content:');
console.log(finalText.slice(0, 1200));
