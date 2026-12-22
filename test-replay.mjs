// Replay the failing question against the live server and report the outcome.
const BASE = 'http://127.0.0.1:18000';
const MODEL = process.argv[2] || 'qwen4-35b-a3b-ud-q4_k_xl';
const QUESTION = process.argv[3] || '联网搜索：一部经典电影系列对一个欧洲国家的旅游业有没有影响?';

async function main() {
  // discover the model id the webui actually exposes
  const bk = await (await fetch(BASE + '/api/backends')).json();
  let model = MODEL;
  const list = (bk.backends || []).flatMap(b => b.models || []);
  if (list.length) model = list.find(m => (m.id || m).includes('qwen')) || (list[0].id || list[0]);
  console.log('using model:', typeof model === 'string' ? model : model.id);

  const t0 = Date.now();
  const r = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: typeof model === 'string' ? model : model.id,
      messages: [{ role: 'user', content: QUESTION }],
      temperature: 0.7,
      stream_options: { include_usage: true },
      thinking: 'High',
      mode: 'bypass',
      stream: true,
    }),
  });
  if (!r.ok) { console.log('HTTP', r.status, (await r.text()).slice(0, 300)); return; }

  let text = '', toolCount = 0, toolNames = [], errors = [], rawXmlLeak = false, finish = null;
  const dec = new TextDecoder();
  let buf = '';
  const reader = r.body.getReader();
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
        if (j.tool) {
          if (j.tool.state === 'running') { toolCount++; if (j.tool.name) toolNames.push(j.tool.name); }
          else if (j.tool.state === 'error') { toolCount++; errors.push(j.tool.error || 'error'); }
          continue;
        }
        if (j.error) { errors.push(String(j.error).slice(0, 200)); continue; }
        const c = j.choices && j.choices[0];
        if (c && c.finish_reason) finish = c.finish_reason;
        const d = c && c.delta;
        if (d && d.content) text += d.content;
      }
    }
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(0);
  rawXmlLeak = /<\|?tool_call|<function=|functions\.|to=functions\./.test(text.slice(0, 400));
  console.log('---RESULT---');
  console.log('seconds:', secs);
  console.log('tool calls:', toolCount, toolNames.join(','));
  console.log('finish_reason:', finish);
  console.log('raw XML leak (first 400 chars):', rawXmlLeak);
  console.log('errors:', errors.length ? errors.join(' | ') : 'none');
  console.log('answer length:', text.length);
  console.log('answer head:', text.slice(0, 300).replace(/\n/g, ' '));
  console.log('answer tail:', text.slice(-200).replace(/\n/g, ' '));
  const fs = await import('node:fs');
  fs.writeFileSync(new URL('./last-answer.txt', import.meta.url), text, 'utf8');
  console.log('full answer written to last-answer.txt');
}
main().catch(e => { console.log('FATAL', e.message); process.exit(1); });