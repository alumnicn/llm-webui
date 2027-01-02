// backup.mjs — daily backup of the shared Strata data store (chats, memory,
// uploads, small state files) into %USERPROFILE%\.strata\data\backup\<date>\.
// Zero dependencies. Runs on a schedule from server.mjs (startup + every 6 h,
// idempotent: same-day reruns only copy changed files). Keeps the most recent
// BACKUP_KEEP days and prunes older snapshot dirs.
//
// Manual run:  F:\Strata\node\node.exe server.mjs --backup-now
//
// What gets copied (all under ~/.strata/data):
//   chats\  (whole tree)   memory\   uploads\
//   memory.json  chat-folders.json  state.json
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const DATA = path.join(os.homedir(), '.strata', 'data');
const BACKUP_ROOT = path.join(DATA, 'backup');
const BACKUP_KEEP = 7; // daily snapshots to keep
// `chats` used to be a directory; since the versioned-library migration it is
// a small pointer file and the real store lives in `history` (library.sqlite
// plus its WAL). Both shapes are handled below.
const DIRS = ['chats', 'memory', 'uploads', 'history'];
const FILES = ['memory.json', 'chat-folders.json', 'state.json'];

let stats = { last: 0, lastOk: false, files: 0, bytes: 0, error: null, kept: 0 };
export function backupStats() { return stats; }

function copyIfChanged(src, dst) {
  // Returns 1 if copied, 0 if identical, throws on IO error.
  let s;
  try { s = fs.statSync(src); } catch { return 0; }
  if (!s.isFile()) return 0;
  try {
    const d = fs.statSync(dst);
    if (d.size === s.size && Math.abs(d.mtimeMs - s.mtimeMs) < 2000) return 0;
  } catch { /* dst missing — copy */ }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return 1;
}

function pruneOld() {
  let days;
  try { days = fs.readdirSync(BACKUP_ROOT); } catch { return 0; }
  days = days.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  let removed = 0;
  while (days.length > BACKUP_KEEP) {
    const old = days.shift();
    try { fs.rmSync(path.join(BACKUP_ROOT, old), { recursive: true, force: true }); removed++; } catch { /* keep going */ }
  }
  return removed;
}

export function backupChats() {
  const t0 = Date.now();
  const day = new Date().toISOString().slice(0, 10);
  const dest = path.join(BACKUP_ROOT, day);
  let copied = 0, bytes = 0, error = null;
  try {
    fs.mkdirSync(dest, { recursive: true });
    for (const d of DIRS) {
      let st;
      try { st = fs.statSync(path.join(DATA, d)); } catch { continue; }
      if (st.isFile()) { copied += copyIfChanged(path.join(DATA, d), path.join(dest, d)); continue; }
      if (!st.isDirectory()) continue;
      for (const f of fs.readdirSync(path.join(DATA, d), { recursive: true })) {
        const rel = path.join(d, f);
        copied += copyIfChanged(path.join(DATA, rel), path.join(dest, rel));
      }
    }
    for (const f of FILES) {
      const src = path.join(DATA, f);
      if (!fs.existsSync(src)) continue;
      copied += copyIfChanged(src, path.join(dest, f));
    }
    const kept = pruneOld();
    const total = bytesSum(dest);
    stats = { last: t0, lastOk: true, files: copied, bytes: total, error: null, kept };
    const mb = (total / 1048576).toFixed(1);
    console.log(`[backup] ${day}: ${copied} file(s) copied, snapshot ${mb} MB, ${kept} pruned, ${Date.now() - t0} ms`);
  } catch (e) {
    error = e && e.message ? e.message : String(e);
    stats = { ...stats, last: t0, lastOk: false, files: copied, bytes, error };
    console.warn('[backup] FAILED: ' + error);
  }
  return stats;
}

function bytesSum(dir) {
  let sum = 0;
  try {
    for (const f of fs.readdirSync(dir, { recursive: true })) {
      try { sum += fs.statSync(path.join(dir, f)).size; } catch { /* gone */ }
    }
  } catch { /* n/a */ }
  return sum;
}

// Schedule from server.mjs: run shortly after boot, then every 6 h.
// Same-day reruns are cheap (only changed files are copied), so several
// watchdog restarts in one day will not duplicate work.
export function scheduleBackup() {
  setTimeout(() => { try { backupChats(); } catch { /* logged inside */ } }, 30_000);
  setInterval(() => { try { backupChats(); } catch { /* logged inside */ } }, 6 * 3600_000).unref();
}