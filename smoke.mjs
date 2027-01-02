// Smoke test for the llm-webui server. Hits the key endpoints of a running
// instance and asserts status + shape. Nothing here needs the desktop app to
// be up: the host-dependent checks degrade to WARN instead of FAIL.
//
//   node smoke.mjs            # default: health, root, backends, douyin, stt
//   node smoke.mjs --stt      # also run douyin &transcribe=1 (slow, first run)
//
// Exit code 0 = no FAIL (WARN is allowed), 1 = at least one FAIL.
const BASE = process.env.SMOKE_BASE || 'http://127.0.0.1:18000';
const DY_URL = process.env.SMOKE_DY || 'https://v.douyin.com/xRqce31B7Vo/';
const withStt = process.argv.includes('--stt');

let failures = 0;
const ok = (name, extra = '') => console.log(`  PASS  ${name}${extra ? ' — ' + extra : ''}`);
const warn = (name, extra = '') => console.log(`  WARN  ${name}${extra ? ' — ' + extra : ''}`);
const fail = (name, extra = '') => { failures++; console.log(`  FAIL  ${name}${extra ? ' — ' + extra : ''}`); };

async function get(p) {
  const r = await fetch(BASE + p, { signal: AbortSignal.timeout(20000) });
  return { status: r.status, body: await r.text(), ctype: r.headers.get('content-type') || '' };
}

// A tiny valid WAV: 1 s of 440 Hz sine, 16-bit mono 22050 Hz. STT should
// answer 200 with a string text (possibly empty — it is a beep, not speech).
function testWav() {
  const rate = 22050, n = rate, data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 12000), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

console.log(`smoke: ${BASE}${withStt ? ' (with douyin transcribe)' : ''}`);

// 1. static root
try {
  const r = await get('/');
  r.status === 200 && /<html/i.test(r.body) ? ok('GET /', '200 html') : fail('GET /', `status ${r.status}`);
} catch (e) { fail('GET /', String(e.message || e)); }

// 2. health endpoint (new): ok flag + uptime + douyin stats object
try {
  const r = await get('/api/health');
  let j = null;
  try { j = JSON.parse(r.body); } catch { }
  if (r.status === 200 && j && j.ok === true && typeof j.uptimeSec === 'number' && j.douyin && typeof j.douyin.recent === 'number') {
    ok('GET /api/health', `uptime ${j.uptimeSec}s, douyin stats ${JSON.stringify(j.douyin)}`);
  } else fail('GET /api/health', `status ${r.status} body ${r.body.slice(0, 120)}`);
} catch (e) { fail('GET /api/health', String(e.message || e)); }

// 3. backends endpoint (host may be offline — that is a WARN, not a FAIL)
try {
  const r = await get('/api/backends');
  let j = null;
  try { j = JSON.parse(r.body); } catch { }
  if (r.status === 200 && j && Array.isArray(j.ips)) ok('GET /api/backends', `${(j.backends || j.backends || []).length} backend(s)`);
  else if (r.status === 503) warn('GET /api/backends', 'Strata Desktop offline (503)');
  else fail('GET /api/backends', `status ${r.status} body ${r.body.slice(0, 120)}`);
} catch (e) { fail('GET /api/backends', String(e.message || e)); }

// 4. douyin parse: PASS when the link yields a title or a play URL; a 200 with
// source "none" and nothing usable is a real FAIL; network errors are WARNs.
try {
  const r = await get('/api/douyin?url=' + encodeURIComponent(DY_URL));
  let j = null;
  try { j = JSON.parse(r.body); } catch { }
  if (r.status === 200 && j && (j.title || j.play)) ok('GET /api/douyin', `${j.source || '?'}: ${String(j.title || '').slice(0, 40) || '(no title)'}`);
  else if (r.status === 200 && j && j.source === 'none' && !j.title && !j.play) fail('GET /api/douyin', 'parsed but empty (source none)');
  else if (r.status === 502) warn('GET /api/douyin', `upstream unreachable: ${String(j && j.error || '').slice(0, 80)}`);
  else fail('GET /api/douyin', `status ${r.status} body ${r.body.slice(0, 120)}`);
} catch (e) { fail('GET /api/douyin', String(e.message || e)); }

// 5. stt: POST a sine-wave WAV, expect 200 + {text: string}
try {
  const r = await fetch(BASE + '/api/stt', {
    method: 'POST', headers: { 'content-type': 'audio/wav' }, body: testWav(),
    signal: AbortSignal.timeout(60000),
  });
  const body = await r.text();
  let j = null;
  try { j = JSON.parse(body); } catch { }
  if (r.status === 200 && j && typeof j.text === 'string') ok('POST /api/stt', `lang=${j.language || '?'}`);
  else fail('POST /api/stt', `status ${r.status} body ${body.slice(0, 120)}`);
} catch (e) { fail('POST /api/stt', String(e.message || e)); }

// 6. optional: full douyin round trip with spoken transcript (slow)
if (withStt) {
  try {
    const r = await get('/api/douyin?url=' + encodeURIComponent(DY_URL) + '&transcribe=1');
    let j = null;
    try { j = JSON.parse(r.body); } catch { }
    if (r.status === 200 && j && j.transcript && typeof j.transcript.text === 'string') {
      ok('GET /api/douyin&transcribe', `transcript ${j.transcript.text.length} chars`);
    } else warn('GET /api/douyin&transcribe', `status ${r.status} transcriptError=${String((j && (j.transcriptError || (j.transcript && j.transcript.error))) || '').slice(0, 80)}`);
  } catch (e) { warn('GET /api/douyin&transcribe', String(e.message || e)); }
}

console.log(failures ? `\nsmoke: ${failures} FAIL` : '\nsmoke: all good');
process.exit(failures ? 1 : 0);