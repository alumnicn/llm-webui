// One-off: give every stored chat message that carries inline images but no
// photos a desktop-visible photos mirror. Re-PUTs each affected chat through
// the local webui proxy, whose PUT handler registers the images in the host
// upload store (see ensurePhotos in server.mjs). Safe to re-run: idempotent.
const BASE = process.env.WEBUI_BASE || 'http://127.0.0.1:18000';
const list = await (await fetch(BASE + '/api/chats')).json();
const rows = Array.isArray(list) ? list : (list.chats || []);
let migrated = 0, skipped = 0, failed = 0;
for (const row of rows) {
  const id = row.id;
  if (!id) continue;
  const g = await (await fetch(BASE + '/api/chats/' + encodeURIComponent(id))).json();
  const session = g.session || g;
  const msgs = Array.isArray(session.messages) ? session.messages : [];
  const need = msgs.some(m => m && Array.isArray(m.images) && m.images.length && !(Array.isArray(m.photos) && m.photos.length));
  if (!need) { skipped++; continue; }
  const rev = g.rev ?? session.rev;
  const headers = { 'content-type': 'application/json' };
  if (rev !== undefined && rev !== null) headers['x-strata-base-rev'] = String(rev);
  const r = await fetch(BASE + '/api/chats/' + encodeURIComponent(id), { method: 'PUT', headers, body: JSON.stringify(session) });
  const j = await r.json().catch(() => ({}));
  if (r.ok) { migrated++; console.log(`migrated ${id} (rev ${rev} -> ${j.rev})`); }
  else { failed++; console.log(`FAILED ${id}: ${r.status} ${JSON.stringify(j).slice(0, 160)}`); }
}
console.log(`done: migrated=${migrated} skipped=${skipped} failed=${failed}`);
