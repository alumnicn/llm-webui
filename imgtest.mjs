// Does the engine count image data-urls as text tokens or as vision tokens?
import fs from 'fs';
const j = JSON.parse(fs.readFileSync(process.env.USERPROFILE + '\\.strata\\data\\chats\\s_9eb6i6szcwjz.json', 'utf8'));
const um = j.session.messages.find(m => Array.isArray(m.images) && m.images.length);
let dataUrl = null;
if (um) {
  const img = um.images[0];
  dataUrl = typeof img === 'string' ? img : (img.url || img.dataUrl || (img.image_url && img.image_url.url));
  if (!dataUrl && img.base64) dataUrl = 'data:image/png;base64,' + img.base64;
}
console.log('dataUrl bytes:', dataUrl ? dataUrl.length : 0, 'prefix:', (dataUrl || '').slice(0, 40));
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
  body: JSON.stringify({
    model: 'qwen4-35b-a3b-ud-q4_k_xl', max_tokens: 4,
    messages: [{ role: 'user', content: [{ type: 'text', text: '图里有什么？一句话。' }, { type: 'image_url', image_url: { url: dataUrl } }] }],
  }),
});
const t = await r.text();
console.log('status', r.status);
try { const o = JSON.parse(t); console.log('usage:', JSON.stringify(o.usage)); console.log('content:', (o.choices && o.choices[0] && o.choices[0].message && o.choices[0].message.content || '').slice(0, 120)); }
catch { console.log(t.slice(0, 400)); }