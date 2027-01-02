# Changelog / 更新日志

All notable changes to this project, newest first. Each entry is bilingual: English first, Chinese second. Dates are local development days.

本项目的重要变更记录，倒序排列。每条均为中英对照（英文在前）。日期为本地开发日。

---

## [2026-12-28]

### EN

- **Added** — Conversation search in the sidebar (`#convSearch`): filters the shared chat list by title as you type, with an empty-state hint; Escape clears. On phones the drawer now focuses the search box when opened, since scrolling a 100+ item list was the only way to find an old chat. Works on desktop too (same code path).
- **Verified** — Mobile viewport: typing "抖音" filtered 100+ conversations down to the 8 matches; no-match state shows a hint; Escape restores the full list; desktop sidebar shows the same control.

### 中文

- **新增** — 侧栏对话搜索（`#convSearch`）：按标题实时过滤共享对话列表，无匹配时给出提示，Esc 清空。手机上打开抽屉自动聚焦搜索框——此前只能滚动 100+ 条列表找旧对话。桌面端同样可用（同一套代码）。
- **验证** — 移动视口：输入「抖音」从 100+ 条过滤到 8 条匹配；空态有提示；Esc 恢复完整列表；桌面侧栏显示同一控件。

---

## [2026-12-25]

### EN

- **Changed** — Removed code duplication across the three video platforms (Douyin / Xiaohongshu / Channels): the rolling failure-rate tracker is now one shared `makeFailStats()` in `lib/util.mjs`; the download→transcribe pipeline is one shared `downloadAndTranscribe()` in `lib/stt.mjs`; the three `/api/douyin|xhs|sph` handlers are driven by a single `VIDEO_APIS` table in `server.mjs`; the three `parse_*` tool branches are driven by a single `VIDEO_TOOLS` table in `lib/tools.mjs`. Behavior unchanged.
- **Removed** — Unreferenced design-snapshot files from the repo root (`ref-app.css`, `ref-strata-index.html`, `ref-tokens.css`) and the stale `server-out.prev.log`.
- **Verified** — `test-parsers.mjs` 37/37, `smoke.mjs` 5/5; live Channels parse + 927-character transcript through the new shared pipeline; `/api/health` stats identical in shape.

### 中文

- **优化** — 三平台（抖音/小红书/视频号）重复代码合并：滚动失败率统计合并为 `lib/util.mjs` 的 `makeFailStats()`；下载→转写管线合并为 `lib/stt.mjs` 的 `downloadAndTranscribe()`；三个 `/api` 路由改由 `server.mjs` 中一张 `VIDEO_APIS` 表驱动；`lib/tools.mjs` 三个 parse 分支改由一张 `VIDEO_TOOLS` 表驱动。行为不变。
- **清理** — 删除仓库根目录无引用的设计快照文件（`ref-app.css`、`ref-strata-index.html`、`ref-tokens.css`）与过期日志 `server-out.prev.log`。
- **验证** — `test-parsers.mjs` 37/37、`smoke.mjs` 5/5；视频号真实链接经新共享管线端到端解析 + 927 字转写；`/api/health` 统计结构不变。

---

## [2026-12-24]

### EN

- **Added** — WeChat Channels (视频号) video parsing, no API key: `parse_sph` tool + `GET /api/sph` (`lib/channels.mjs`). A `weixin.qq.com/sph/…` share link only redirects to a JS shell outside WeChat, so parsing goes through the public wx.defou.ai parse worker, which relays the two-step lookup and returns author, description, cover and H.264/H.265 direct links (plain mp4); h264 preferred, h265 kept as backup URL. Public posts only; the worker's reachability is monitored by rolling failure stats in `GET /api/health` (`sph` block).
- **Added** — Channels spoken-audio transcription (default on): downloads via the signed direct URL with automatic h265 fallback, decoded by local faster-whisper, cached per sph id.
- **Added** — Chat cards for `weixin.qq.com/sph/…` / `channels.weixin.qq.com` links: same inline-player card as Douyin/XHS (📹 title bar, `/vidproxy` playback, collapsible transcript, "open in WeChat" fallback), resolved through `/api/sph`.
- **Added** — Offline parser regression tests extended with `parseSph` (now 37 assertions total).
- **Verified** — Real link parsed end-to-end (title / author / cover); transcript of 927 characters produced; `smoke.mjs` and `test-parsers.mjs` PASS.

### 中文

- **新增** — 微信视频号视频解析，免费无 API key：`parse_sph` 工具 + `GET /api/sph`（`lib/channels.mjs`）。`weixin.qq.com/sph/…` 分享链在微信外只跳转出一个 JS 壳，故解析经公开的 wx.defou.ai 解析 Worker 中转（两步查询：元宝接口 + get_feed_info），返回作者、描述、封面与 H.264/H.265 直链（明文 mp4）；优先 h264、h265 作备用地址。仅支持公开作品；Worker 可达性由 `GET /api/health` 的 `sph` 块滚动统计监控。
- **新增** — 视频号口播转写（默认开）：经签名直链下载、失败自动切 h265 备用，本地 faster-whisper 识别，按 sph id 缓存。
- **新增** — 聊天内 `weixin.qq.com/sph/…` / `channels.weixin.qq.com` 链接卡片：与抖音/小红书同款内嵌播放器卡片（📹 标题栏、经 `/vidproxy` 播放、口播文案折叠块、"在微信打开"回退），解析走 `/api/sph`。
- **新增** — 解析器离线回归测试扩展 `parseSph`（现共 37 项断言）。
- **验证** — 真实链接端到端解析（标题/作者/封面）；转写 927 字口播文案；`smoke.mjs` 与 `test-parsers.mjs` 通过。

## [2026-12-24]

### EN

- **Added** — Xiaohongshu (小红书) video parsing, no API key: `parse_xhs` tool + `GET /api/xhs` (`lib/xhs.mjs`). Follows `xhslink.com` short links to the note page and extracts the `window.__INITIAL_STATE__` JSON with string-aware brace counting (handles both the share-page `noteData.data.noteData` and the explore-page `note.noteDetailMap` shapes); returns title, author, duration, cover, signed `masterUrl` plus an unsigned backup URL.
- **Added** — Xiaohongshu spoken-audio transcription: `transcribe` parameter (default on, ≤30 min), downloads via the signed URL with automatic fallback to the unsigned backup, decoded by local faster-whisper, cached per note id; rolling failure stats exposed via `GET /api/health` (`xhs` block).
- **Added** — Chat cards for `xhslink.com` / `xiaohongshu.com` links: same inline-player card as Douyin (📕 title bar, `/vidproxy` playback, collapsible transcript, "open in Xiaohongshu" fallback), resolved through `/api/xhs`.
- **Verified** — Real link parsed end-to-end (title / author / 182s duration); transcript of 1038 characters produced; the live model invoked `parse_xhs` autonomously in chat; `smoke.mjs` PASS.
- **Added** — Daily data backup (`lib/backup.mjs`): `~/.strata/data` (chats, memory, uploads, state files) snapshotted to `~/.strata/data/backup/<date>/` on boot + every 6 h; same-day reruns copy only changed files; 7 daily snapshots kept, older ones pruned; status exposed via `GET /api/health` (`backup` block); manual pass via `node server.mjs --backup-now`.
- **Added** — Offline parser regression tests (`test-parsers.mjs`, 25 assertions): fixture-based `fetch` mock exercises `extractStateJson`, `findNote`, `parseXhs` and `parseDouyin` without network. Two latent bugs found and fixed by these tests: Douyin share-page titles/authors with `\uXXXX` escapes were not decoded; XHS duration now also falls back to `media.duration` when the stream entry omits it.
- **Removed** — 17 throwaway diagnostic/one-off scripts from the repo root (calibrate, est-size, imgtest, e2e, import-session, test-bing/fit/fit2/realgm-timeout/replay/search/search2/wiki×5); the reusable suites (`smoke`, `test-render`, `test-keyed`) and tool scripts stay. The sync leak whitelist is now empty.

### 中文

- **新增** — 小红书视频解析，免费无 API key：`parse_xhs` 工具 + `GET /api/xhs`（`lib/xhs.mjs`）。跟随 `xhslink.com` 短链到笔记页，用字符串感知的花括号计数提取 `window.__INITIAL_STATE__`（兼容分享页 `noteData.data.noteData` 与探索页 `note.noteDetailMap` 两种形态）；返回标题、作者、时长、封面、签名播放地址 + 无签名备用地址。
- **新增** — 小红书口播转写：`transcribe` 参数（默认开，≤30 分钟），下载优先签名地址、失败自动切无签名备用地址，本地 faster-whisper 识别，按笔记 id 缓存；滚动失败率统计进 `GET /api/health`（`xhs` 块）。
- **新增** — 聊天内 `xhslink.com` / `xiaohongshu.com` 链接卡片：与抖音同款内嵌播放器卡片（📕 标题栏、经 `/vidproxy` 播放、口播文案折叠块、"在小红书打开"回退），解析走 `/api/xhs`。
- **验证** — 真实链接端到端解析（标题/作者/182 秒时长）；转写 1038 字口播文案；活模型在对话中自主调用 `parse_xhs` 成功；`smoke.mjs` 通过。
- **新增** — 数据每日备份（`lib/backup.mjs`）：`~/.strata/data`（聊天、记忆、上传、状态文件）启动后 + 每 6 小时快照到 `~/.strata/data/backup/<日期>/`；同日重跑只拷变更文件；保留 7 天、自动清理更早快照；状态进 `GET /api/health`（`backup` 块）；手动执行 `node server.mjs --backup-now`。
- **新增** — 解析器离线回归测试（`test-parsers.mjs`，25 项断言）：用 fixture mock `fetch`，不联网覆盖 `extractStateJson`、`findNote`、`parseXhs`、`parseDouyin`。测试揪出并修复两个潜在 bug：抖音分享页 `\uXXXX` 转义的标题/作者此前不解码；小红书时长在 stream 条目缺失时回退到 `media.duration`。
- **移除** — 仓库根部 17 个一次性诊断/调试脚本（calibrate、est-size、imgtest、e2e、import-session、test-bing/fit/fit2/realgm-timeout/replay/search/search2/wiki×5）；保留可复用套件（`smoke`、`test-render`、`test-keyed`）与工具脚本。同步泄漏白名单随之清空。

## [2026-12-24]

### EN

- **Added** — Cross-conversation long-term memory: new `remember` / `recall` agent tools backed by `lib/memory.mjs` (`~/.strata/data/memory.json`, ≤300 entries, atomic writes, exact-text dedupe). `remember` stores one durable fact per call; `recall` scores entries by Latin-word + CJK-bigram overlap.
- **Added** — Automatic memory injection: in tool mode, the top 3 stored memories matching the user's latest message are appended to the system prompt, so new conversations start with prior context. Tool activity shows as 记住 / 回忆 blocks in the UI.
- **Verified** — End-to-end on the live engine: fact taught in chat A (`remember` tool call) was correctly answered in a fresh chat B (`recall` tool call): "你的猫叫咪咪，是一只橘猫". `node --check` + `smoke.mjs` 6/6 PASS.

### 中文

- **新增** — 跨对话长期记忆：新增 `remember` / `recall` 工具，存储实现在 `lib/memory.mjs`（`~/.strata/data/memory.json`，上限 300 条，原子写入，同文本去重）。`remember` 每次存一条持久事实；`recall` 按英文词 + 中文双字组合重叠打分检索。
- **新增** — 记忆自动注入：工具模式下，与用户最新消息匹配的前 3 条记忆追加进系统提示，新对话自带先前上下文。工具调用在界面上显示为「记住 / 回忆」折叠块。
- **验证** — 活引擎端到端实测：对话 A 中用 `remember` 存入的事实，在全新对话 B 中通过 `recall` 正确答出「你的猫叫咪咪，是一只橘猫」。`node --check` + `smoke.mjs` 6/6 通过。

## [2026-12-24]

### EN

- **Changed** — `server.mjs` split by domain into `lib/` modules (`util`, `stt`, `browser`, `export`, `search`, `images`, `douyin`, `tools`); readability refactor with identical behavior, verified line-by-line against the previous single file; `export {…}` re-exports keep the public surface unchanged.
- **Added** — `GET /api/health` returning `{ ok, uptimeSec, port, tlsPort, douyin: { recent, fails, failRate } }`; rolling failure rate over the last 20 Douyin parses, console warning (10-minute throttle) when recent ≥5 attempts fail ≥50%.
- **Added** — `smoke.mjs` endpoint smoke test (`/`, `/api/health`, `/api/backends`, `/api/douyin`, `POST /api/stt` with generated sine-wave WAV; `--stt` adds the full Douyin transcription chain); exit code 1 on failure. Verified 6/6 PASS.

### 中文

- **变更** — `server.mjs` 按域拆分为 `lib/` 模块（`util`、`stt`、`browser`、`export`、`search`、`images`、`douyin`、`tools`）；只拆阅读性、行为不变，与拆分前逐行比对验证；`export {…}` 再导出保持对外接口不变。
- **新增** — `GET /api/health`，返回 `{ ok, uptimeSec, port, tlsPort, douyin: { recent, fails, failRate } }`；抖音解析最近 20 次滚动失败率，最近 ≥5 次且失败率 ≥50% 时控制台告警（10 分钟节流）。
- **新增** — `smoke.mjs` 接口冒烟测试（`/`、`/api/health`、`/api/backends`、`/api/douyin`、`POST /api/stt` 自带生成正弦波 WAV；`--stt` 追加抖音整链转写），失败退出码 1。实测 6/6 通过。

## [2026-12-23]

### EN

- **Added** — Free Douyin video parsing, no API key: `parse_douyin` tool + `GET /api/douyin`; primary path scrapes the share page (title/author/duration/cover/playback URL, watermark removed), public-API fallback, 302 resolution for short links.
- **Added** — Chat cards for Douyin links (title + author + duration + embedded player), client-side per-URL caching; playback proxied via `/vidproxy` (manual redirect following, no Referer, Range forwarding for seeking) with CDN direct-connect fallback.
- **Added** — Local ASR transcription of Douyin audio: `transcribe` parameter (on by default), transcript cached per video, ≤30-minute limit; faster-whisper GPU worker mode (`--serve`, stdin/stdout JSON lines) with serial queue scheduling, 15-minute idle recycle, warm-up, 3-failure fallback to one-shot mode; CUDA fp16 with automatic CPU int8 fallback.
- **Improved** — Transcription speed for a 12-second clip: 26 s → 4 s cold / ~1 s warm.

### 中文

- **新增** — 抖音视频解析，完全免费无 API key：`parse_douyin` 工具 + `GET /api/douyin`；主路抓分享页（标题/作者/时长/封面/播放地址，`/playwm/`→`/play/` 去水印），公共 API 兜底，`v.douyin.com` 短链 302 解析。
- **新增** — 聊天内抖音链接卡片（标题 + 作者 + 时长 + 内嵌播放器），客户端按 URL 缓存；播放经 `/vidproxy`（手动跟跳最多 5 次、不发 Referer、转发 Range 支持拖进度条），失败回退 CDN 直连。
- **新增** — 抖音口播本地转写：`transcribe` 参数（默认开），按视频 id 缓存，≤30 分钟才转写；faster-whisper 常驻 worker 模式（`--serve`，stdin/stdout JSON 行协议），串行队列调度、闲置 15 分钟回收、启动预热、连续 3 次失败回退一次性模式；CUDA fp16 异常自动回退 CPU int8。
- **优化** — 转写提速：12 秒视频 26 秒 → 冷 4 秒 / 热约 1 秒。

## [2026-12-21]

### EN

- **Fixed** — Empty answers on mobile (#26): a 188 KB inline base64 image stored in chat history pushed prompts to 148,051 tokens, over the engine's 131,072 limit → engine 400 and empty bubbles. Base64 token estimation corrected (≈1 token/char); oversized images stored to `gen/` and referenced by short links; on overflow the most recent tool results are trimmed to 2000 chars; frontend writes error text instead of failing silently. Replay of the original data returned a full answer in 6.8 s.

### 中文

- **修复** — 移动端空回答（#26）：188 KB 内嵌 base64 图存入聊天记录并随追问重发，提示词 148,051 tokens 超引擎上限 131,072 → 引擎 400、空气泡。base64 按约 1 token/字符估算；大图存盘 `gen/` 改短链接；超限时最近工具结果裁到 2000 字符；前端失败写入报错文字。原始数据回放 6.8 秒返回完整答案。

## [2026-12-18]

### EN

- **Added** — Image answers: `web_image` (image search with Wikimedia Commons keyless fallback) and `gen_image` (ComfyUI Z-Image-Turbo, port scan 8189/8188, artifacts in `gen/`); `/imgproxy` hotlink bypass; frontend renders `![alt](url)` with automatic fallback.
- **Added** — Tool-call collapsing: consecutive calls merge into a "used N tools" bar with per-type labels.
- **Added** — `/api/*` request logging (method/path/source IP) to diagnose "phone sends but no reply" reports (#25: stale HTTPS cert after regeneration).

### 中文

- **新增** — 图文回复：`web_image`（图片搜索，Wikimedia Commons 无密钥兜底）与 `gen_image`（ComfyUI Z-Image-Turbo，端口扫描 8189/8188，产物存 `gen/`）；`/imgproxy` 绕防盗链；前端 `![alt](url)` 渲染、加载失败自动回退。
- **新增** — 工具调用折叠条：连续调用合并为「使用了 N 个工具」，标签按类型区分。
- **新增** — `/api/*` 请求日志（方法/路径/来源 IP），用于排查"手机发送无回复"（#25：证书重生成后旧标签页连接失效）。

## [2026-12-16 → 12-17]

### EN

- **Fixed** — Over-searching: hard budget of 12 tool calls per turn with automatic wrap-up; fallback chain: forced final answer → tool-less retry → XML leak guard.
- **Added** — Keyless search rework: DuckDuckGo → Bing fallback + parallel Wikipedia full-text search; relevance ranking (title hit 3 pts, body 1 pt); descriptive user agent to avoid rate limits. Optional free API providers: Tavily (~1000 calls/month, verified), Brave (card required), Exa (current default, best results), Perplexity, DeepSeek.
- **Added** — `LANGUAGE_HINT` injected into every request for pure-Chinese output (full-width punctuation, localized place names; proper nouns/URLs/code kept as-is).
- **Improved** — Markdown rendering: GFM tables, long-token overflow guard, bare-link autolinking; mobile layout alignment with the desktop app.

### 中文

- **修复** — 过度搜索：工具调用硬预算 12 次、到顶自动收尾；兜底链：强制收尾 → 无工具重试 → XML 防漏屏。
- **新增** — 无密钥搜索改造：DuckDuckGo→Bing 兜底 + 维基百科双路并行；相关度排序（标题命中 3 分、正文 1 分）；描述性 UA 防限流。可选免费 API：Tavily（约 1000 次/月，已验证）、Brave（需绑卡）、Exa（当前默认，实测最佳）、Perplexity、DeepSeek。
- **新增** — `LANGUAGE_HINT` 注入所有请求，纯中文输出（全角标点、地名中文化；专名/网址/代码保留原文）。
- **优化** — Markdown 渲染：GFM 表格、长 token 溢出守卫、裸链接识别；手机排版对齐桌面版。

## [2026-12-15]

### EN

- **Added** — Watchdog: auto-restart on crash, graceful stop when the engine is offline for 120 s, silent login launch.
- **Added** — Local speech recognition: faster-whisper fallback when the browser's Web Speech API can't reach the cloud (Android).
- **Fixed** — Search cut off mid-answer: tool-round cap raised 6 → 10, final round forces a written answer.
- **Fixed** — Context-overflow 400s: three-tier automatic compression (90K token budget).
- **Improved** — UI aligned with the desktop app; press feedback on the send button.

### 中文

- **新增** — 看门狗：崩溃自动拉起；引擎离线 120 秒自动停；登录静默启动。
- **新增** — 本地语音识别：浏览器 Web Speech API 连不上云端（安卓）时回退 faster-whisper。
- **修复** — 搜索中断：工具轮上限 6→10，最终轮强制写出答案。
- **修复** — 上下文超限 400：三级自动压缩（预算 90K token）。
- **优化** — 界面对齐桌面版；发送按钮按压反馈。

## [2026-12-14]

### EN

- **Changed** — Full UI rebuild reusing the desktop app's UI kit; shared chat history with live rename/delete sync (SSE); Ollama integration removed.

### 中文

- **变更** — 界面全面重做，复用桌面端 UI kit；与桌面共享聊天记录、重命名/删除实时同步；移除 Ollama 集成。

## [2026-12-13]

### EN

- **Added** — HTTPS and QR-code onboarding: scan to open on a phone (camera/mic require HTTPS).

### 中文

- **新增** — HTTPS 与扫码接入：手机扫码即用（摄像头/麦克风需要 HTTPS）。

## [2026-12-12]

### EN

- **Added** — Project started: zero-dependency Node proxy from scratch, wired to the local engine on port 18500.

### 中文

- **新增** — 立项：零依赖 Node 代理从零搭建，接入本地引擎（端口 18500）。