import fs from 'fs';
const est = (s) => {
  let cjk = 0, other = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) cjk++;
    else other++;
  }
  return cjk + Math.ceil(other / 4);
};
for (const f of ['w_mxope9sx1l5i1o', 's_9eb6i6szcwjz']) {
  const j = JSON.parse(fs.readFileSync(process.env.USERPROFILE + '\\.strata\\data\\chats\\' + f + '.json', 'utf8'));
  const msgs = j.session.messages;
  let tools = 0, toolText = 0, estT = 0;
  const roles = {};
  for (const m of msgs) {
    roles[m.role] = (roles[m.role] || 0) + 1;
    let c = m.content;
    if (Array.isArray(c)) c = JSON.stringify(c);
    if (typeof c === 'string') estT += est(c) + 6;
    if (Array.isArray(m.tools) && m.tools.length) {
      tools += m.tools.length;
      for (const t of m.tools) { toolText += (t.text || '').length; estT += est(t.text || ''); }
    }
    if (m.tool_calls) estT += est(JSON.stringify(m.tool_calls));
  }
  console.log(f, 'msgs', msgs.length, JSON.stringify(roles), 'toolMsgs', tools, 'toolBytes', toolText, 'estTokens', estT);
}