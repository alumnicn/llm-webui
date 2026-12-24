# llm-webui

[English](#english) | [中文](#中文) | [What's New](WHATSNEW.md) | [Changelog](CHANGELOG.md)

---

## English

A mobile-friendly web UI for a **local LLM engine**, in the spirit of self-hosted UIs like Unsloth's — no cloud required. It is a zero-dependency Node.js proxy that sits in front of a local inference engine (OpenAI-compatible API) and serves a chat web app you open on your phone or any device on the LAN.

> This is the web UI half of **Strata**, a local-first assistant stack: the desktop app and this web UI share one chat store and stay in sync in real time.

### Features

- **Streaming chat** over SSE, with server-side agent tool loop (bounded rounds + tool-call budget, graceful final-answer fallback)
- **Shares chat history with the desktop app** — same store (`~/.strata/data/chats/*.json`), live SSE sync, rename/delete propagate both ways
- **Built-in tools**
  - `web_search` — parallel keyless search (DuckDuckGo → Bing fallback + Wikipedia full-text API), relevance ranking; optional API providers (Exa / Tavily / Brave / Perplexity / DeepSeek) switchable at runtime
  - `web_fetch` — direct fetch + reader proxy + headless-browser stage with hard timeouts and Cloudflare handling
  - `web_image` — image search with hotlink-proof proxy
  - `gen_image` — local image generation via ComfyUI (auto port detection), artifacts saved and served from `/gen/`
  - `remember` / `recall` — cross-conversation long-term memory: durable facts about you are stored in `~/.strata/data/memory.json` and relevant memories are auto-injected into new conversations
  - `parse_douyin` / `parse_xhs` / `parse_sph` — Douyin, Xiaohongshu & WeChat Channels (视频号) video links resolve to title, author, cover and a direct video URL, with a local spoken-audio transcript (口播文案); pasted links render as inline video cards
- **Local speech-to-text** — faster-whisper fallback when the browser's Web Speech API can't reach the cloud (Android)
- **Image uploads** (multimodal; large images are stored to disk and referenced by short links to protect the context window)
- **Context guard** — three-tier automatic compression so long conversations never exceed the engine's window
- **Rich rendering** — Markdown (GFM tables, formulas), inline previews for HTML documents in chat, document-style data cards, shareable long-image / PDF export of any answer
- **PWA** — installable, offline shell, service-worker versioned
- **HTTPS + QR code** — self-signed cert, scan to open on a phone (camera/mic need HTTPS); optional Tailscale for off-LAN access
- **Watchdog** — auto-restarts the proxy if it crashes; stops it gracefully when the engine goes offline

### Architecture

```
Phone / Browser  ⇄  server.mjs (zero-dependency Node proxy, HTTP 18000 / HTTPS 18443)
                        ⇅  SSE live-sync
Desktop app  ⇄  shared chat store (~/.strata/data/chats/*.json)
                        ⇅  OpenAI-compatible API
Local engine (e.g. llama.cpp-style server, context 131k)  +  ComfyUI  +  faster-whisper
```

### Project Mindmap

Full-project overview — goals, server, media, frontend, mobile/PWA and ops:

![llm-webui project mindmap](mindmap.en.svg)

### Quick start

Requirements: Node.js (any the proxy uses only built-in modules), optional Python 3 for STT, optional ComfyUI for image generation.

```bash
# point it at your engine (edit the base URL / API key at the top of server.mjs)
node server.mjs
# then open:
#   http://<your-lan-ip>:18000   or   https://<your-lan-ip>:18443  (QR code on first page)
```

On Windows the repo ships `start-webui.cmd`, a `watchdog.ps1` (auto-restart, engine-aware) and a startup VBS for silent launch.

### Layout

```
server.mjs        zero-dependency proxy: chat SSE, agent tool loop, TLS/startup, discovery, export re-exports
lib/              domain modules split out of the proxy: util, stt, browser, export, search, images, douyin, xhs, channels, tools, memory, backup
public/           web app (vanilla JS, no build step), PWA service worker
stt.py            faster-whisper local STT (GPU worker mode: python stt.py --serve)
watchdog.ps1      keep-alive / auto-restart
smoke.mjs         endpoint smoke test (health/backends/douyin/stt) — run after every change
test-*.mjs        regression & replay tests (run with plain node)
HANDOFF.zh.md     handoff document — condensed engineering notes (Chinese)
HANDOFF.en.md     handoff document — condensed engineering notes (English)
```

### Tests

```bash
node --check server.mjs
node smoke.mjs          # endpoint smoke test — run this first
node test-parsers.mjs   # offline parser regression (Douyin/XHS fixtures, no network)
node test-render.mjs    # markdown renderer regression suite
node test-keyed.mjs     # search provider wiring test
```

---

## 中文

一个面向**本地大模型引擎**的手机端 Web UI，理念与 Unsloth 等自托管界面一致——无需云端。它是一个零依赖的 Node.js 代理，架在本地推理引擎（OpenAI 兼容 API）前面，对外提供手机/局域网任意设备可直接打开的聊天网页。

> 这是 **Strata** 本地助手体系的网页端：桌面应用与本 Web UI 共享同一份聊天记录，实时互相同步。

### 功能

- **流式对话**（SSE），服务端代理 agent 工具循环（轮数上限 + 工具调用预算，收尾兜底链）
- **与桌面端共享聊天记录**——同一份存储（`~/.strata/data/chats/*.json`），SSE 实时同步，重命名/删除双向传播
- **内置工具**
  - `web_search`——无密钥并行检索（DuckDuckGo→Bing 兜底 + 维基百科全文 API）+ 相关度排序；可运行时切换 API 提供商（Exa / Tavily / Brave / Perplexity / DeepSeek）
  - `web_fetch`——直连抓取 + reader 代理 + 无头浏览器阶段，硬性超时与 Cloudflare 处理
  - `web_image`——图片搜索，自带防盗链代理
  - `gen_image`——ComfyUI 本地生图（端口自动探测），产物存盘经 `/gen/` 提供
  - `remember` / `recall`——跨对话长期记忆：你的持久事实存入 `~/.strata/data/memory.json`，新对话自动注入相关记忆
  - `parse_douyin` / `parse_xhs` / `parse_sph`——抖音、小红书与微信视频号链接解析出标题、作者、封面和直链播放地址，附本地口播转写（口播文案）；聊天中的链接自动渲染成内嵌视频卡片
- **本地语音识别**——浏览器 Web Speech API 连不上云端（安卓）时回退 faster-whisper
- **图片上传**（多模态；大图存盘改短链接，保护上下文窗口）
- **上下文守卫**——三级自动压缩，长对话永不超引擎窗口
- **富渲染**——Markdown（GFM 表格、公式）、聊天内 HTML 文档内联预览、文档风格数据卡片、任意回答可导出长图 / PDF
- **PWA**——可安装、离线壳、Service Worker 版本化
- **HTTPS + 二维码**——自签证书，手机扫码即开（摄像头/麦克风需要 HTTPS）；可选 Tailscale 外网访问
- **看门狗**——崩溃自动拉起；引擎离线时优雅停机

### 架构

```
手机 / 浏览器  ⇄  server.mjs（零依赖 Node 代理，HTTP 18000 / HTTPS 18443）
                        ⇅  SSE 实时同步
桌面端  ⇄  共享聊天记录（~/.strata/data/chats/*.json）
                        ⇅  OpenAI 兼容 API
本地引擎（131K 上下文）  +  ComfyUI  +  faster-whisper
```

### 项目脑图

全项目总览——目标、服务端、媒体、前端、移动/PWA、工程保障：

![llm-webui 项目脑图](mindmap.zh.svg)

### 快速开始

依赖：Node.js（代理只用内置模块）；STT 可选 Python 3；生图可选 ComfyUI。

```bash
# 把 server.mjs 顶部的引擎地址 / API key 改成你的，然后：
node server.mjs
# 打开：
#   http://<局域网IP>:18000  或  https://<局域网IP>:18443（首页有二维码）
```

Windows 下附带 `start-webui.cmd` 一键启动、`watchdog.ps1` 保活（引擎感知自动重启）与登录静默启动的 VBS。

### 目录

```
server.mjs        零依赖代理：聊天 SSE、agent 工具循环、TLS/启动、发现与后端探测、导出再导出
lib/              从代理拆出的领域模块：util、stt、browser、export、search、images、douyin、xhs、channels、tools、memory、backup
public/           前端（原生 JS，无构建步骤）、PWA Service Worker
stt.py            faster-whisper 本地语音识别（GPU 常驻模式：python stt.py --serve）
watchdog.ps1      保活 / 自动重启
smoke.mjs         接口冒烟测试（health/backends/douyin/stt）——改完服务先跑它
test-*.mjs        回归与回放测试（直接 node 运行）
HANDOFF.zh.md     交接文档——工程要点简版（中文）
HANDOFF.en.md     交接文档——工程要点简版（英文）
```

### 测试

```bash
node --check server.mjs
node smoke.mjs          # 接口冒烟测试——先跑这个
node test-parsers.mjs   # 解析器离线回归（抖音/小红书/视频号 fixture，不联网）
node test-render.mjs    # markdown 渲染回归
node test-keyed.mjs     # 搜索提供商接线测试
```

---

## License / 许可

See [LICENSE](LICENSE) — personal testing use, all rights reserved.

- **EN**: This project is shared for **personal study, testing, and evaluation only** — no commercial use, public hosting, or redistribution without permission. The software is provided **"AS IS"**, without warranty of any kind; you run it at your own risk, and no support or compatibility guarantee is offered.
- **中文**：本项目**仅供个人学习、测试与评估使用**——未经许可不得商用、公开托管或再分发。软件按**"现状"（AS IS）**提供，不作任何担保；运行风险由使用者自担，不提供支持或兼容性保证。