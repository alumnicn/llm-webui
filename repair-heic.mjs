// One-off repair: convert stored images whose bytes the engine cannot read
// (HEIC mislabeled as image/png from old phone uploads) to JPEG in place.
// Run: F:\Strata\node\node.exe repair-heic.mjs
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const dir = path.join(process.env.USERPROFILE, '.strata', 'data', 'chats');
const FF = path.join(process.env.LOCALAPPDATA || '', 'VideoCaptioner', 'resource', 'bin', 'ffmpeg.exe');

const engineOk = b64 => {
  const head = Buffer.from(b64.slice(0, 16), 'base64');
  const h = head.toString('hex');
  if (h.startsWith('ffd8ff') || h.startsWith('89504e47') || h.startsWith('47494638')) return true;
  return h.startsWith('52494646') && head.slice(8, 12).toString('latin1') === 'WEBP';
};

const conv = async b64 => {
  const stem = path.join(os.tmpdir(), `fix-${Date.now()}-${process.pid}`);
  const src = stem + '.img', dst = stem + '.jpg';
  await fs.promises.writeFile(src, Buffer.from(b64, 'base64'));
  await new Promise((resolve, reject) => {
    const p = spawn(FF, ['-y', '-hide_banner', '-loglevel', 'error', '-i', src,
      '-frames:v', '1', '-q:v', '3', '-vf', 'scale=min(1600\\,iw):-2', dst], { windowsHide: true });
    p.on('error', reject);
    p.on('close', code => (code === 0 ? resolve() : reject(new Error('ffmpeg exit ' + code))));
  });
  const out = (await fs.promises.readFile(dst)).toString('base64');
  await fs.promises.unlink(src).catch(() => { });
  await fs.promises.unlink(dst).catch(() => { });
  return out;
};

let total = 0;
for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'index.json')) {
  const p = path.join(dir, f);
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  let fixed = 0;
  for (const m of (j.session && j.session.messages) || []) {
    for (const im of m.images || []) {
      const b64 = im.b64 || (im.dataUrl || '').split(',').pop();
      if (engineOk(b64)) continue;
      const out = await conv(b64);
      im.dataUrl = 'data:image/jpeg;base64,' + out;
      im.b64 = out;
      fixed++;
      console.log('fixed', f, m.role);
    }
  }
  if (fixed) {
    j.rev = (j.rev || 0) + 1;
    j.savedAt = new Date().toISOString();
    fs.writeFileSync(p, JSON.stringify(j));
    console.log('saved', f, 'rev', j.rev);
    total += fixed;
  }
}
console.log('done, images fixed:', total);
