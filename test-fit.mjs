// Replay the bloated chat history (same shape buildPayloadMessages sends)
// against /api/chat and report whether the engine 400 is gone.
import fs from 'fs';
const p = process.env.USERPROFILE + '\\.strata\\data\\chats\\w_mxope9sx1l5i1o.json';
const j = JSON.parse(fs.readFileSync(p, 'utf8'));
const msgs = [];
for (const m of j.session.messages) {
  if (m.role === 'assistant' && Array.isArray(m.tools) && m.tools.length) {
    msgs.push({
      role: 'assistant', content: m.content || null,
      tool_calls: m.tools.map(t => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args || {}) } })),
    });
    for (const t of m.tools) msgs.push({ role: 'tool', tool_call_id: t.id, name: t.name, content: t.text || '' });
  } else {
    msgs.push({ role: m.role, content: m.content });
  }
}
const raw = JSON.stringify(msgs);
console.log('history messages:', msgs.length, 'raw bytes:', raw.length);

const r = await fetch('http://127.0.0.1:18000/api/chat', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'qwen4-35b-a3b-ud-q4_k_xl', messages: msgs, mode: 'auto' }),
});
console.log('status', r.status);
const text = await r.text();
let content = '', err = '';
for (const line of text.split('\n')) {
  if (!line.startsWith('data:')) continue;
  const pl = line.slice(5).trim();
  if (pl === '[DONE]') continue;
  let o; try { o = JSON.parse(pl); } catch { continue; }
  if (o.error) err = o.error;
  const d = o.delta || (o.choices && o.choices[0] && o.choices[0].delta);
  if (d && d.content) content += d.content;
}
console.log('engine error:', err || '(none)');
console.log('content length:', content.length);
console.log('---- tail 400 ----');
console.log(content.slice(-400));