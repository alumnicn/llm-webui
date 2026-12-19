// Ask the engine for the true prompt_tokens of the w_mxope history (no fitting).
import fs from 'fs';
const p = process.env.USERPROFILE + '\\.strata\\data\\chats\\w_mxope9sx1l5i1o.json';
const j = JSON.parse(fs.readFileSync(p, 'utf8'));
const msgs = [];
for (const m of j.session.messages) {
  if (m.role === 'assistant' && Array.isArray(m.tools) && m.tools.length) {
    msgs.push({ role: 'assistant', content: m.content || null, tool_calls: m.tools.map(t => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args || {}) } })) });
    for (const t of m.tools) msgs.push({ role: 'tool', tool_call_id: t.id, name: t.name, content: t.text || '' });
  } else msgs.push({ role: m.role, content: m.content });
}
const dir = process.env.USERPROFILE + '\\.strata\\data\\native-instances';
const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort((a, b) => fs.statSync(dir + '\\' + b).mtimeMs - fs.statSync(dir + '\\' + a).mtimeMs);
let auth = null, base = null;
for (const f of files) {
  const o = JSON.parse(fs.readFileSync(dir + '\\' + f, 'utf8'));
  if (o.port && o.host) { base = `http://${o.host}:${o.port}`; auth = o.api_key || ''; break; }
}
const r = await fetch(base + '/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer ' + auth } : {}) },
  body: JSON.stringify({ model: 'qwen4-35b-a3b-ud-q4_k_xl', messages: msgs, max_tokens: 8 }),
});
const t = await r.text();
console.log('status', r.status);
try { const o = JSON.parse(t); console.log('usage:', JSON.stringify(o.usage)); } catch { console.log(t.slice(0, 300)); }