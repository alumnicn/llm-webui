# What's New / 最新动态

> Latest release highlights, English first, Chinese second.
> Full history: [CHANGELOG.md](CHANGELOG.md) / 完整历史见 [CHANGELOG.md](CHANGELOG.md)。

## 2026-12-25 — WeChat Channels video parsing & transcription / 视频号解析与口播转写

**EN**

- WeChat Channels (视频号) links now parse like Douyin/XHS: paste a `weixin.qq.com/sph/…` share link (or the whole share text) and it renders as an inline video card with the spoken-audio transcript (口播文案). Public posts only.
- Because the share page is a JS shell outside WeChat, parsing relays through a public parse worker that returns the H.264/H.265 direct links; its reachability is monitored in `/api/health` (`sph` block).
- Offline regression tests extended to the new parser (37 assertions, no network needed).

**中文**

- 视频号链接现在和抖音/小红书一样可解析：粘贴 `weixin.qq.com/sph/…` 分享链（或整段分享文案）即渲染成内嵌视频卡片并附口播转写。仅支持公开作品。
- 分享页在微信外只是 JS 壳，解析经公开 Worker 中转取回 H.264/H.265 直链；其可达性由 `/api/health` 的 `sph` 块监控。
- 离线回归测试扩展到新解析器（现共 37 项断言，无需联网）。

## 2026-12-24 — Daily data backup & parser regression tests / 数据每日备份与解析器回归测试

**EN**

- Your chat history is now backed up automatically: `~/.strata/data` (chats, memory, uploads) is snapshotted to `~/.strata/data/backup/<date>/` on boot and every 6 hours; only changed files are re-copied within the same day and the 7 most recent daily snapshots are kept. Backup status is visible in `/api/health`; run a manual pass with `node server.mjs --backup-now`.
- New offline regression tests for the Douyin/Xiaohongshu scrapers (`test-parsers.mjs`, 25 assertions, no network needed) — and they immediately paid off: two latent bugs found and fixed (undecoded `\uXXXX` titles on Douyin share pages; an XHS duration fallback).
- Repo housekeeping: 17 throwaway diagnostic scripts removed; the reusable test suites and tool scripts stay.

**中文**

- 聊天记录现在自动备份：`~/.strata/data`（聊天、记忆、上传）在启动后及每 6 小时快照到 `~/.strata/data/backup/<日期>/`；同一天内只重拷变更文件，保留最近 7 天快照。备份状态可在 `/api/health` 查看；手动执行 `node server.mjs --backup-now`。
- 抖音/小红书解析器新增离线回归测试（`test-parsers.mjs`，25 项断言，无需联网）——上线即见效：揪出并修复两个潜在 bug（抖音分享页 `\uXXXX` 转义标题未解码；小红书时长缺少 stream 字段时的回退）。
- 仓库清理：移除 17 个一次性诊断脚本；保留可复用测试套件与工具脚本。

## 2026-12-24 — Xiaohongshu video parsing & transcription / 小红书视频解析与口播转写

**EN**

- Pasted **Xiaohongshu (小红书)** share links now resolve like Douyin ones: a new `parse_xhs` tool and `GET /api/xhs` extract the note title, author, duration, cover and a direct video URL — no API key, one page scrape with the `xsec_token` carried by the share link.
- Spoken-audio transcription (口播文案) works the same way as Douyin: the mp4 is downloaded (signed URL first, unsigned backup on failure) and decoded by local faster-whisper; the result is cached per note.
- Chat messages containing `xhslink.com` / `xiaohongshu.com` links render an inline video card (📕 title bar, embedded player via `/vidproxy`, collapsible transcript, "open in Xiaohongshu" fallback).

**中文**

- 粘贴**小红书**分享链接现在和抖音一样直接解析：新增 `parse_xhs` 工具 + `GET /api/xhs`，取出笔记标题、作者、时长、封面和直链播放地址——无 API key，一次页面抓取（分享链接自带的 `xsec_token` 即授权凭证）。
- 口播转写与抖音同一套路：下载 mp4（优先签名地址，失败自动切无签名备用地址）交本地 faster-whisper 识别，按笔记 id 缓存。
- 聊天中的 `xhslink.com` / `xiaohongshu.com` 链接渲染成内嵌视频卡片（📕 标题栏、经 `/vidproxy` 的播放器、口播文案折叠块、"在小红书打开"回退链接）。

## 2026-12-24 — Cross-conversation memory / 跨对话长期记忆

**EN**

- New `remember` / `recall` agent tools: durable facts about you (name, city, devices, preferences, ongoing projects) are saved to `~/.strata/data/memory.json` and can be looked up from **any later conversation** — previously every chat started from zero.
- Relevant memories are auto-injected into the system prompt of each tool-mode request (keyword recall, top 3), so even a brand-new chat starts with context you already shared.
- Zero-dependency keyword store (`lib/memory.mjs`): Latin-word + CJK-bigram overlap scoring, exact-text dedupe, 300-entry cap, atomic writes. Verified end-to-end: teach a fact in one chat → correctly recalled in a fresh chat.

**中文**

- 新增 `remember` / `recall` 工具：你的持久事实（名字、城市、设备、偏好、进行中的项目）存入 `~/.strata/data/memory.json`，之后的**任何新对话**都能查到——此前每个会话都是从零开始。
- 工具模式下每次请求自动把相关记忆（关键词检索、最多 3 条）注入系统提示，全新对话也自带你以前说过的上下文。
- 零依赖关键词存储（`lib/memory.mjs`）：英文词 + 中文双字组合重叠打分、同文本去重、上限 300 条、原子写入。已端到端验证：一个对话里教的事实，在新对话中被正确回忆。

## 2026-12-24 — Modularity & observability / 模块化与可观测性

**EN**

- `server.mjs` split into focused `lib/` modules — `util`, `stt`, `browser`, `export`, `search`, `images`, `douyin`, `tools`. Readability refactor only: identical behavior, verified line-by-line against the previous single file (2590 → 1226 lines in the entry point).
- New `GET /api/health`: uptime, listening ports, and a rolling Douyin-parse failure rate over the last 20 attempts; the server logs a console warning when the recent failure rate reaches 50%, so a silently broken parser is noticed.
- New `smoke.mjs`: one-command endpoint smoke test (`/`, `/api/health`, `/api/backends`, `/api/douyin`, `POST /api/stt` with a generated sine-wave WAV), with exit codes — run it after every change.

**中文**

- `server.mjs` 按域拆分为 `lib/` 模块——`util`、`stt`、`browser`、`export`、`search`、`images`、`douyin`、`tools`。只拆阅读性、行为不变，与拆分前的单文件逐行比对验证（入口 2590 → 1226 行）。
- 新增 `GET /api/health`：运行时长、监听端口、抖音解析最近 20 次的滚动失败率；失败率 ≥50% 时服务端控制台告警，解析静默坏掉也能被发现。
- 新增 `smoke.mjs`：一条命令的接口冒烟测试（`/`、`/api/health`、`/api/backends`、`/api/douyin`、`POST /api/stt` 自带生成正弦波 WAV），带退出码——改完服务先跑它。

## 2026-12-23 — Free Douyin video parsing & local transcription / 免费抖音解析与本地转写

**EN**

- Douyin share links in chat render as cards (title, author, duration, cover) with an embedded player — parsing is completely free, no API key: the share page is scraped first, a public API as fallback; playback goes through a referer-proof `/vidproxy` that follows redirects and forwards HTTP Range so seeking works.
- Spoken audio of Douyin videos is transcribed fully locally with faster-whisper: a resident GPU worker (CUDA fp16, automatic CPU int8 fallback) keeps the model warm, so a 12-second clip transcribes in about 1 second hot (was 26 seconds).
- Cards fetch the transcript asynchronously and show it in a collapsible block; failures hide the block instead of breaking the card.

**中文**

- 聊天中的抖音链接自动渲染成卡片（标题、作者、时长、封面）并内嵌播放器——解析完全免费、无任何 API key：主路抓分享页、公共 API 兜底；播放经防防盗链的 `/vidproxy`（手动跟跳转、转发 Range，支持拖动进度条）。
- 抖音口播转写完全本地：faster-whisper 常驻 GPU worker（CUDA fp16，异常自动回退 CPU int8）保温模型，12 秒视频热态约 1 秒出文本（改造前 26 秒）。
- 卡片异步请求转写、折叠块展示；失败只隐藏该块，不影响卡片本身。

## 2026-12-21 — Empty-answer fix / 空回答修复

**EN**

- Fixed mobile "empty bubble" answers: oversized inline base64 images are now stored on disk and referenced by short links; base64 token estimation corrected (≈1 token/char instead of ≈1/4); recent tool results are trimmed before the engine window is exceeded, so a single big image can no longer 400 the engine.

**中文**

- 修复移动端"空气泡"：大图存盘改短链接，不再内嵌 base64；base64 按约 1 token/字符估算（原低算约 3 倍）；超限时先裁剪最近工具结果——单张大图再也不会把引擎顶到 400。

## 2026-12-18 — Image answers / 图文回复

**EN**

- `web_image` tool: keyless image search (Wikimedia Commons fallback) with a hotlink-proof proxy; `gen_image`: local ComfyUI generation with auto port detection, artifacts served from `/gen/`. Consecutive tool calls collapse into one "used N tools" bar.

**中文**

- 新增 `web_image`：无密钥图片搜索（Wikimedia Commons 兜底）+ 防盗链代理；`gen_image`：ComfyUI 本地生图、端口自动探测，产物经 `/gen/` 提供。连续工具调用合并为「使用了 N 个工具」折叠条。

## 2026-12-15 → 12-17 — Foundations / 基础能力

**EN**

- Watchdog auto-restart (engine-aware); local faster-whisper STT fallback; keyless parallel web search (DuckDuckGo → Bing + Wikipedia) with relevance ranking and optional API providers; pure-Chinese output guard; GFM rendering and mobile layout polish; three-tier context compression.

**中文**

- 看门狗自动拉起（引擎感知）；本地 faster-whisper 语音识别兜底；无密钥并行搜索（DuckDuckGo→Bing + 维基百科）+ 相关度排序、可选 API 提供商；纯中文输出守卫；GFM 渲染与手机排版打磨；三级上下文压缩。