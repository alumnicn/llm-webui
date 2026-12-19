// Replay the big desktop session (the chat the phone had open) through /api/chat.
import fs from 'fs';
const j = JSON.parse(fs.readFileSync(process.env.USERPROFILE + '\\.strata\\data\\chats\\s_9eb6i6szcwjz.json', 'utf8'));
const msgs = [];
for (const m of j.session.messages) {
  if (m.role === 'assistant' && Array.isArray(m.tools) && m.tools.length) {
    msgs.push({ role: 'assistant', content: (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)) || null, tool_calls: m.tools.map(t => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args || {}) } })) });
    for (const t of m.tools) msgs.push({ role: 'tool', tool_call_id: t.id, name: t.name, content: t.text || '' });
  } else if (m.role === 'user' && Array.isArray(m.images) && m.images.length) {
    const c = [];
    const txt = typeof m.content === 'string' ? m.content : '';
    if (txt) c.push({ type: 'text', text: txt });
    for (const i of m.images) c.push({ type: 'image_url', image_url: { url: i.dataUrl || i } });
    msgs.push({ role: 'user', content: c });
  } else msgs.push({ role: m.role, content: (typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')) });
}
msgs.push({ role: 'user', content: '用一句话总结这个对话目前聊了什么。' });
const r = await fetch('http://127.0.0.1:18000/api/chat', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'qwen4-35b-a3b-ud-q4_k_xl', messages: msgs, mode: 'chat' }),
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
console.log('content:', content.slice(0, 300));