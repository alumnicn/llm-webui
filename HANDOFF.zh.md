# llm-webui 交接文档（公开简版 · 中文）

[English](HANDOFF.en.md)

> 本文档为对外公开版：已去除会话 ID、对话标题、API key、本机路径等私人信息，
> 并把 45+ 条开发记录归纳为专题。完整逐条记录保留在私有仓库历史中。

## 1. 项目概况

手机可访问的本地大模型 Web UI，是本地助手体系（桌面端 + 网页端）的网页部分：

- 零依赖 Node 代理 `server.mjs`（只用 Node 内置模块），HTTP 18000 / HTTPS 18443，扫码即连；
- 与桌面端共享同一份聊天库（`~/.strata/data/chats/*.json`），SSE 实时双向同步；
- 流式对话 + 服务端 agent 工具循环；图片上传（多模态）；本地语音识别；
- 联网搜索 / 网页抓取 / 图片搜索 / 本地生图（ComfyUI）；
- PWA 可安装；任意回答可导出长图或 PDF；
- HTTPS 自签证书（手机麦克风/摄像头权限要求 HTTPS）。

## 2. 启动与保活

- 启动：`node server.mjs`（后台运行）。改代码后必须重启服务进程。
- 看门狗 `watchdog.ps1` 每 8 秒检查：
  - 引擎 `/health` 返回 `loaded=true` 且代理端口未监听 → 自动拉起（崩溃自愈）；
  - 引擎离线超过 120 秒 → 优雅停掉代理；引擎回来后自动再拉起。
- 登录时由启动文件夹的 VBS 静默启动（无终端窗口）。
- 注意：代理进程属于看门狗进程树，杀看门狗会连带杀掉 webui。

## 3. 架构与关键文件

| 文件 | 职责 |
| --- | --- |
| `server.mjs` | 零依赖代理：`/api/chat` SSE 流式 + agent 工具循环；上下文守卫；搜索/抓取/图片/STT/导出端点 |
| `stt.py` | faster-whisper `small` / int8 / CPU 本地语音识别；模型目录 `<project>/models`（首跑自动下载） |
| `public/app.js` | 前端全部逻辑：渲染器 `md()`、大会话虚拟化、SSE 处理、导出 |
| `public/sw.js` | Service Worker（版本化缓存，改前端须升版本号） |
| `watchdog.ps1` | 保活 / 自动重启 / 引擎离线停机 |
| `test-*.mjs` | 回归与回放测试（直接 `node` 运行，见 §6） |

agent 工具循环要点：`MAX_ROUNDS = 10`、`TOOL_CALL_BUDGET = 12`；收尾轮置
`forceFinal` + `tool_choice:'none'`；仍吐工具则去全部工具定义重试一次；
最终轮开头缓冲判定原始 XML 泄漏，命中则整轮丢弃不上屏。

## 4. 环境事实与坑（重要）

- 引擎为本地 OpenAI 兼容服务，上下文上限 **131072**，且**从不截断**——超限直接 400。
- 引擎 `api_key` 从桌面端实例配置目录读取（取含 host+port 的最新文件），勿硬编码。
- 图片不是上下文溢出元凶：888KB JPEG 仅计约 305 vision token；
  真正的坑是**工具结果里的内嵌 base64**（约 1 token/字符）。
- 自研 `estTokens`（CJK 1/字、其他 1/4 字符）比引擎真实计数低约 10%，90K 预算安全。
- 聊天文件结构：`{v, rev, savedAt, session:{id, title, messages:[...]}}`；
  assistant 消息可带 `.tools[]`。
- 桌面端导入 API：`POST /api/chats/import`，需 `x-strata-client` 请求头。
- **Windows 编码坑**：用 shell 默认编码追加文本会造成 GBK/UTF-8 混排，
  托管平台会把整份文档判为错误编码（全站乱码）；统一用 UTF-8 无 BOM 写文件。
- **Windows spawn 坑**：子进程（如 python）用 fd stdio 传文件描述符，
  管道在部分沙箱下会 EPERM。
- 引擎配置 JSON 修改后须整体重启桌面进程才生效；回合中途重启桌面会切断当轮回复。

## 5. 工程要点（按专题归纳）

### 5.1 搜索

- 无密钥路径：DuckDuckGo→Bing 兜底 + 维基百科全文 API 双路并行
  （`Promise.allSettled`），零重叠过滤、相关度排序（标题命中 3 分、正文 1 分）、去重取前 12。
- API 提供商：Exa / Tavily / Brave / Perplexity / DeepSeek，
  配置文件 `search-config.json` 每次搜索实时重读，改 `provider` 字段即切换、无需重启；
  实测 Exa 质量与速度最佳。
- 弱结果判定：查询 token 命中不足一半才回退 Bing 重搜。

### 5.2 上下文守卫

- 三级自动压缩：保留最近 12 条原样 → 旧工具结果/正文截断 → 最近工具结果也截到
  2000 字符 → 再超继续截 500/700 字符。
- 大 base64 图存盘改短链接；`estTokens` 对长 base64 按约 1 token/字符计。
- 前端失败时把报错文字写入消息，不留空气泡。

### 5.3 渲染与导出

- Markdown 渲染器：GFM 表格、公式、HTML 预览条、```html 整文档内联预览、
  文档风格数据卡片、参考来源块超链接化。
- 大坑：HTML 属性里的 Markdown 须先处理（否则整行落进 alt 属性不渲染）。
- 导出：按移动端 420px 排版导出，短回答 3x / 长会话 2x 分块拼接自适应纹理上限；
  另有 PDF 导出与查看器路由（视图页 / 裸页 / 长图截图）。
- 排版：助手回复文档式平铺（无卡片边框）、连续图片合并横排、
  ChatGPT 式回答排版；明暗双主题。

### 5.4 图片与语音

- 图片搜索：API 提供商 + Wikimedia Commons 无密钥兜底；`/imgproxy` 绕防盗链。
- 本地生图：ComfyUI 工作流经端口自动探测，产物存 `gen/` 由服务端直接提供。
- 语音识别回退链：浏览器 Web Speech API → 本地 faster-whisper
  （安卓浏览器连不上云识别时的兜底，已端到端验证）。

### 5.5 同步与 PWA

- SSE 事件：`user_message` / `chat` / `rename` / `delete` / `new_chat` / `import`，
  导入前比对会话 id 防重复，重命名/删除按 rev 比对，多客户端一致。
- PWA：Service Worker 版本化缓存、导航预载、离线壳、manifest 图标；
  改前端资源必须升 SW 版本号，否则客户端拿旧缓存。

## 6. 验证与测试

```bash
node --check server.mjs          # 语法
node --check public/app.js
node --check public/sw.js
node test-render.mjs             # 渲染回归（毒样本 + 真实历史冒烟）
node test-fit.mjs                # 长会话上下文压缩回放
node test-replay.mjs             # 对着活服务器端到端回放，统计工具调用/XML 泄漏
node test-search2.mjs            # 搜索排序单元测试
```

## 7. 已知问题与待办

- 60K+ 字符的超长对话偶发重复循环（模型侧退化；建议长对话开新会话）。
- 长图截图约需 7 秒。
- 已明确推迟：会话管理 UI（重命名/删除/搜索）、webui 鉴权 token、
  PWA 完善（断网排队/更新提示）、桌面端自动补丁、多提供商并行搜索、
  摘要替代硬截断、上下文计量条、多模型切换 UI。