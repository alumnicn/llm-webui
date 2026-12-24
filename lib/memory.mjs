// Cross-conversation long-term memory for the webui: a small JSON store plus
// keyword recall, so facts the user shares in one chat can be used in later
// ones. Zero-dependency; storage follows the other .strata conventions:
// %USERPROFILE%\.strata\data\memory.json — an array of { id, text, ts }.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const MEM_DIR = path.join(os.homedir(), '.strata', 'data');
const MEM_FILE = path.join(MEM_DIR, 'memory.json');
const MAX_ENTRIES = 300; // cap the store; oldest entries drop off first

function load() {
  try {
    const j = JSON.parse(fs.readFileSync(MEM_FILE, 'utf8'));
    return Array.isArray(j) ? j.filter(e => e && typeof e.text === 'string' && e.text.trim()) : [];
  } catch { return []; }
}

function save(list) {
  fs.mkdirSync(MEM_DIR, { recursive: true });
  const tmp = MEM_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 1), 'utf8');
  fs.renameSync(tmp, MEM_FILE); // atomic-ish: a crash never leaves a half file
}

// Tokenize for matching: Latin words (2+ chars) plus CJK bigrams. Chinese has
// no spaces, so adjacent-character pairs are the cheapest usable overlap unit;
// a lone CJK character is kept as-is (single-character queries still work).
export function tokens(text) {
  const s = String(text || '').toLowerCase();
  const words = s.match(/[a-z0-9_]{2,}/g) || [];
  const cjk = s.match(/[\u4e00-\u9fff]/g) || [];
  const bigrams = [];
  if (cjk.length === 1) bigrams.push(cjk[0]);
  for (let i = 0; i + 1 < cjk.length; i++) bigrams.push(cjk[i] + cjk[i + 1]);
  return [...new Set([...words, ...bigrams])];
}

// Store one fact. Dedupes on exact text (case-insensitive); trims to 300 chars.
// Returns { entry, created } or null for empty input.
export function remember(text) {
  const t = String(text || '').trim().slice(0, 300);
  if (!t) return null;
  const list = load();
  const norm = t.toLowerCase();
  const dup = list.find(e => e.text.toLowerCase() === norm);
  if (dup) return { entry: dup, created: false };
  const entry = {
    id: 'm_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    text: t,
    ts: new Date().toISOString().slice(0, 10),
  };
  list.push(entry);
  save(list.slice(-MAX_ENTRIES));
  return { entry, created: true };
}

// Keyword recall: score every entry by how many query tokens it contains and
// return the best `max` hits with score > 0 (newer first on ties).
export function recall(query, max = 5) {
  const q = tokens(query);
  if (!q.length) return [];
  return load()
    .map(e => {
      const set = new Set(tokens(e.text));
      let score = 0;
      for (const t of q) if (set.has(t)) score++;
      return { id: e.id, text: e.text, ts: e.ts || '', score };
    })
    .filter(e => e.score > 0)
    .sort((a, b) => b.score - a.score || String(b.ts).localeCompare(String(a.ts)))
    .slice(0, max)
    .map(({ id, text, ts }) => ({ id, text, ts }));
}