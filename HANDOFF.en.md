# llm-webui Handoff Document (public, condensed · English)

[中文](HANDOFF.zh.md)

> Public version: conversation IDs, chat titles, API keys and local paths have been
> removed, and 45+ development records are summarized by topic. The full itemized
> history lives in the private repository history.

## 1. Overview

A mobile-friendly web UI for a local LLM — the web half of a local assistant stack
(desktop app + web app):

- Zero-dependency Node proxy `server.mjs` (built-in modules only), HTTP 18000 /
  HTTPS 18443, scan a QR code to connect;
- Shares one chat store with the desktop app (`~/.strata/data/chats/*.json`),
  live two-way SSE sync;
- Streaming chat with a server-side agent tool loop; image upload (multimodal);
  local speech-to-text;
- Web search / page fetch / image search / local image generation (ComfyUI);
- Installable PWA; any answer exportable as a long image or PDF;
- Self-signed HTTPS (phones require HTTPS for mic/camera).

## 2. Running & keep-alive

- Start: `node server.mjs` (in background). Restart the server after code changes.
- Watchdog `watchdog.ps1` checks every 8 seconds:
  - engine `/health` reports `loaded=true` and the proxy port is not listening →
    auto-start (crash self-healing);
  - engine offline for over 120 s → stop the proxy gracefully; it comes back
    automatically when the engine returns.
- Started silently at login via a VBS in the Startup folder (no console window).
- Note: the proxy lives in the watchdog's process tree — killing the watchdog
  also kills the web UI.

## 3. Architecture & key files

| File | Responsibility |
| --- | --- |
| `server.mjs` | Zero-dependency proxy: `/api/chat` SSE streaming + agent tool loop; context guard; search/fetch/image/STT/export endpoints |
| `stt.py` | faster-whisper `small` / int8 / CPU local STT; models under `<project>/models` (auto-downloaded on first run) |
| `public/app.js` | All frontend logic: `md()` renderer, long-chat virtualization, SSE handling, export |
| `public/sw.js` | Service Worker (versioned cache; bump the version on every frontend change) |
| `watchdog.ps1` | Keep-alive / auto-restart / engine-aware shutdown |
| `test-*.mjs` | Regression & replay tests (run directly with `node`, see §6) |

Agent tool loop essentials: `MAX_ROUNDS = 10`, `TOOL_CALL_BUDGET = 12`; the final
round sets `forceFinal` + `tool_choice:'none'`; if a tool call still comes back,
retry once with all tool definitions removed; the final round buffers its first
characters to detect raw-XML leakage and drops the whole round on a hit.

## 4. Environment facts & pitfalls (important)

- The engine is a local OpenAI-compatible server with a **131072**-token context
  that **never truncates** — exceeding it returns 400.
- The engine `api_key` is read from the desktop app's instance-config directory
  (newest file containing host+port); never hardcode it.
- Images are not the context-overflow culprit: an 888KB JPEG counts as ~305 vision
  tokens; the real trap is **inline base64 inside tool results** (~1 token/char).
- The custom `estTokens` estimator (CJK 1/char, others 1/4 char) undercounts the
  engine by ~10%, so a 90K budget is safe.
- Chat file shape: `{v, rev, savedAt, session:{id, title, messages:[...]}}`;
  assistant messages may carry `.tools[]`.
- Desktop import API: `POST /api/chats/import`, requires an `x-strata-client` header.
- **Windows encoding trap**: appending text with the shell's default encoding mixes
  GBK and UTF-8 in one file, and hosting platforms then misjudge the whole
  document's encoding (everything renders as mojibake); always write UTF-8 no BOM.
- **Windows spawn trap**: pass child-process (e.g. python) I/O via fd stdio;
  pipes hit EPERM under some sandboxes.
- Engine config JSON changes require a full desktop-process restart; killing the
  desktop mid-round cuts off that round's reply.

## 5. Engineering highlights (by topic)

### 5.1 Search

- Keyless path: DuckDuckGo→Bing fallback + Wikipedia full-text API in parallel
  (`Promise.allSettled`), zero-overlap junk filtering, relevance ranking
  (title hit 3 pts, body 1 pt), dedupe, top 12.
- API providers: Exa / Tavily / Brave / Perplexity / DeepSeek — `search-config.json`
  is re-read on every search, so switching `provider` needs no restart;
  Exa measured best in both quality and speed.
- Weak-result rule: fall back to Bing only when fewer than half of the query tokens
  match.

### 5.2 Context guard

- Three-tier automatic compression: keep the latest 12 messages verbatim → truncate
  old tool results/bodies → truncate even recent tool results to 2000 chars →
  further to 500/700 chars if still over.
- Large base64 images are saved to disk and referenced by short links; `estTokens`
  counts long base64 at ~1 token/char.
- On failure the frontend writes the error text into the message — no empty bubbles.

### 5.3 Rendering & export

- Markdown renderer: GFM tables, formulas, HTML strip previews, full-document
  ```html inline previews, document-style data cards, hyperlinked reference lists.
- Big trap: Markdown inside HTML attributes must be processed first, or the whole
  line ends up inside an `alt` attribute and never renders.
- Export: renders at the 420px mobile layout; 3x scale for short answers, 2x
  tiled capture for long ones (auto-adapts to the texture limit); PDF export and
  viewer routes (view page / raw page / long-image screenshot) as well.
- Typography: document-style flat assistant replies (no card borders), consecutive
  images merged into rows, ChatGPT-like answer typography; light and dark themes.

### 5.4 Images & speech

- Image search: API providers + Wikimedia Commons keyless fallback; `/imgproxy`
  bypasses hotlink protection.
- Local image generation: ComfyUI workflows found by port auto-detection; artifacts
  stored under `gen/` and served directly by the server.
- STT fallback chain: browser Web Speech API → local faster-whisper
  (fallback for Android browsers that can't reach cloud recognition; verified
  end-to-end).

### 5.5 Sync & PWA

- SSE events: `user_message` / `chat` / `rename` / `delete` / `new_chat` / `import`;
  session-id comparison before import prevents duplicates; rename/delete compared
  by rev; consistent across multiple clients.
- PWA: versioned Service Worker cache, navigation preload, offline shell, manifest
  icons; bump the SW version on every frontend asset change or clients keep the
  stale cache.

## 6. Verification & tests

```bash
node --check server.mjs          # syntax
node --check public/app.js
node --check public/sw.js
node test-render.mjs             # renderer regression (poison samples + real-history smoke)
node test-fit.mjs                # long-conversation context compression replay
node test-replay.mjs             # end-to-end replay against a live server; counts tool calls / XML leaks
node test-search2.mjs            # search ranking unit tests
```

## 7. Known issues & backlog

- Conversations over 60K characters occasionally fall into repetition loops
  (model-side degeneration; start a new chat for very long sessions).
- Long-image screenshots take ~7 seconds.
- Explicitly deferred: chat management UI (rename/delete/search), webui auth token,
  PWA polish (offline queue / update prompts), desktop auto-patching, parallel
  multi-provider search, summarization instead of hard truncation, context usage
  meter, multi-model switcher UI.