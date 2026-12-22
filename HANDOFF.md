# llm-webui 项目交接文档

日期：2026-12-15（2026-12-16 更新：无密钥搜索质量改造，见 §5.7；2026-12-18 更新：
渲染层加固 + 大会话虚拟化，见 §5.9 / §5.10）。本文档是旧会话（s_9eb6i6szcwjz）
存档导入新会话时的全量上下文。

## 1. 项目是什么

手机可访问的 Strata 桌面大模型 Web UI（llm-webui）。与桌面端共享同一份聊天状态库
（`~/.strata/data/chats/*.json`），SSE 同步。已实现功能：

- 文本对话、流式输出、SSE 同步桌面端；
- 图片上传（多模态，引擎按 vision token 计费）；
- 本地语音识别（faster-whisper，替代安卓上连不上的 Web Speech API 云识别）；
- 工具调用：`web_search` / `web_fetch`，服务端复刻桌面 agent 循环；
- HTTPS 18443（手机麦克风权限要求 HTTPS）+ 双二维码（HTTP/HTTPS）；
- 输入框美化对齐 Strata 桌面版，发送按钮按压反馈。

## 2. 如何启动

- 工作目录：`C:\Users\alumn\Documents\Strata\Workspace\llm-webui`
- 启动：`F:\Strata\node\node.exe server.mjs`（后台运行）。
  **node 不在 PATH，只有 `F:\Strata\node\node.exe`。**
- 端口：HTTP 18000、HTTPS 18443。手机访问 `https://<电脑局域网IP>:18443`。
- `start-webui.cmd` 有一键脚本。改代码后必须重启服务器进程。
- **看门狗（2026-12-15 加）**：`watchdog.ps1` 每 8 秒检查：
  - 引擎 18500 `/health` 返回 `loaded=true`（模型加载完成）且 18000 未监听
    → 自动拉起 `server.mjs`（崩溃也会自动重启）；
  - 引擎离线持续超过 120 秒（`$offlineGraceSec`，如用户退出 Strata）
    → 杀掉 server.mjs（只匹配命令行以 `server.mjs` 结尾的 node 进程），
    Strata 回来后自动再拉起。
  登录时由启动文件夹
  `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\StrataWebUI-Watchdog.vbs`
  静默启动（计划任务方案因需要管理员权限被拒）。两条路径均已端到端验证。
  注意：server.mjs 是看门狗用 Start-Process 拉起的，属其进程树——杀看门狗
  会连带杀掉 webui。改代码后重启：先杀 server.mjs 进程，看门狗 8 秒内会拉
  新进程；或手动杀看门狗再手动启动。

## 3. 架构与关键文件

- `server.mjs`（零依赖 Node 代理，约 1230 行）：
  - `/api/chat`：SSE 流式 + 服务端 agent 工具循环 `streamStrata()`；
    `MAX_ROUNDS = 10`、`TOOL_CALL_BUDGET = 12`（累计工具调用达预算即收尾）；
    收尾轮仍要调工具时置 `forceFinal`，`tool_choice:'none'`（引擎拒绝则
    `delete out.tools` 兜底）；若仍吐工具调用（结构化或原始 XML 文本），
    `startNoToolsRetry()` 去掉全部工具定义 + 追加一条"直接写答案"的 user 消息
    再试一次；最终轮开头缓冲 12 字符判定原始 XML 泄漏（`RAW_CALL_RE`），
    是则整轮丢弃不上屏。工具事件以 `data: {"tool":{...}}` 推给浏览器。
  - `fitToContext()` / `estTokens()` / `estMsgTokens()`：上下文超限守卫（见 §5.4）。
  - `web_search` 并行检索（2026-12-16 改造，见 §5.7）：`Promise.allSettled` 同时跑
    [DDG→Bing 兜底（原 web 路径）] + [维基百科全文 API]，`keepRelevant()` 滤掉零重叠
    垃圾，`relevanceScore()`（标题命中 3× 正文）降序，去重取前 12。`weakResults()`
    仍在 web 路径内：查询 token 只匹配一半以下时回退 Bing 再搜。
  - `POST /api/stt`：收音频 blob，spawn `python stt.py`（**fd stdio，不能用管道，
    沙箱下管道会 EPERM**），返回 `{text, language}`。
- `stt.py`：`python stt.py <audio> [lang|auto]`；faster-whisper `small`、int8、CPU；
  `download_root=<llm-webui>/models`（首跑自动下载）；`sys.stdout.reconfigure(utf-8)`
  修 Windows GBK 乱码。
- `public/app.js`：前端；`buildPayloadMessages()` 回放完整历史（含保存的工具调用与
  结果文本、图片 dataUrl）。渲染层与大会话虚拟化见 §5.9 / §5.10（`md()`、
  `renderChat()`、`loadOlder()`、`openChat(id, keepScroll)`）。
- `public/app.css`、`public/index.html`：桌面同款 UI。
- `server.crt` / `server.key`：自签证书。
- 验证脚本：`test-fit.mjs`（回放 w_mxope9sx1l5i1o）、`test-fit2.mjs`（回放
  s_9eb6i6szcwjz）、`test-replay.mjs`（向活服务器回放任意问题并统计工具调用/
  XML 泄漏/最终答案）、`test-render.mjs`（前端 `md()` 渲染回归，见 §5.9）、
  `calibrate.mjs` / `imgtest.mjs` / `est-size.mjs`（校准用）。

## 4. 环境事实（重要，别踩坑）

- 引擎：`http://127.0.0.1:18500`，模型 `qwen4-35b-a3b-ud-q4_k_xl`，
  上下文 **131072**，支持 `tool_choice:'none'`。
  `api_key` 在 `~/.strata/data/native-instances/*.json`（取含 host+port 的最新文件）。
- **引擎从不截断**：prompt 超 131072 直接 400
  `request exceeds the context window`。
- 图片不是溢出元凶：888KB 的 JPEG dataUrl 引擎只计 ~305 vision token。
- `estTokens` 估算（CJK 1/字、其他 1/4 字符）比引擎真实计数**低约 10%**
  （实测 est 201809 vs 引擎 221061），所以 90K 预算是安全的。
- 聊天文件结构：`{v, rev, savedAt, session:{id, title, messages:[...]}}`；
  assistant 消息可能带 `.tools[]`（`{id,name,args,state,text,error,...}`）。
- Strata 主机：`http://127.0.0.1:8791`；会话导入 API：
  `POST /api/chats/import`，body `{sessions:[sessionObj]}`，必须带
  `x-strata-client` 头；session.id 需满足 `/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/`。
- Python 3.12 + faster-whisper 已装好，pypi / huggingface 可达。
- 旧会话 `s_9eb6i6szcwjz`（本项目的开发过程）保留在聊天库里供追溯。

## 5. 已完成并验证的修复

1. **语音识别**：安卓浏览器 Web Speech API 连不上谷歌云 → `network` 错误时回退
   MediaRecorder 录音 + `POST /api/stt` 本地识别。已端到端验证。
2. **搜索/回答老中断**：工具轮上限 6→10，且 `forceFinal` 真正接线（之前是死代码），
   最终轮 `tool_choice:'none'` 强制写出成文答案。已验证产出 1300+ 字中文长答案。
3. **搜索质量**：DuckDuckGo 对中文影视类查询返回无关结果时，`weakResults` 旧逻辑
   只要一个 token 命中就跳过回退；改为需半数 token 命中，否则 Bing 兜底。
4. **上下文 400（204K > 131K）**：`fitToContext()` 三级压缩——
   保留最近 12 条原样；旧工具结果截 1200 字、旧正文截 2000 字；
   仍超则丢弃最旧的工具调用组（保留最近 2 组）；再超截 500/700 字。
   预算 `CONTEXT_BUDGET = 90000`。已用两个真实会话回放验证（200、无报错、语义连贯）。
5. **UI**：composer 对齐桌面版（`.composer-add/mic/send/stop`、token
   `--st-send-bg:#263142`、`--st-r-xl:24px`）；发送/停止按钮 `:active` 缩放反馈；
   空输入禁发。
6. **过度搜索 + 无答案收尾**（w_mxope9sx1l5i1o「人皮客栈」会话暴露）：
   - `TOOL_HINT` 加省钱约束：简单问题 ≤1-2 次搜索、告知 12 次硬预算、
     弱结果只换词一次、够证据就停手写答案。
   - 服务器端硬预算 `TOOL_CALL_BUDGET = 12`：累计工具调用达到预算即置
     `forceFinal`（与 `MAX_ROUNDS` 同一收尾路径），不再执行新一轮工具。
   - 收尾兜底链：forceFinal 轮仍要调工具（结构化或原始 XML）→ `startNoToolsRetry()`
     （删 tools + user 消息"直接写答案"）再试一次；两次都失败才发 error 事件。
   - 最终轮内容开头缓冲 12 字符做 `RAW_CALL_RE` 判定，原始工具调用 XML 不再漏屏。
   - 验证：`test-replay.mjs` 回放原问题（见 §6）。
7. **无密钥搜索质量改造**（2026-12-16，「如何改进搜索质量」）：
   - **根因**：无密钥 DDG/Bing 对中文/中英混合的长尾查询本身给不出相关结果
     （Bing 返回"感冒vs流感/Paycheck Advance"等热门兜底，DDG 返回 daycare）——
     解析器没坏，是源能力弱。`F:\Strata\host\server\web-search-*.mjs` 是桌面共享
     只读模块，所有改进都做在 server.mjs 层。
   - **新架构**：`web_search` 用 `Promise.allSettled` 并行跑
     [DDG→Bing 兜底（原 web 路径，结果标 `source:'web'`）] + [维基百科全文搜索 API
     （无密钥、稳定、百科类问题最可靠）]。两边各过 `keepRelevant()`（查询 token 零
     重叠＝趋势流垃圾，剔除），合并去重后按 `relevanceScore()` 降序取前 12。
     `relevanceScore` 标题命中计 3 分、正文/URL 命中计 1 分——真正讲查询主体的条目
     排在只是顺带提及的页面前面。`queryTokens()` 提取 2+ 字符词去英文停用词，CJK
     无空格串补 2-gram。
   - **维基百科三个实测关键点**：
     ① **User-Agent 是命门**：浏览器 UA（Chrome/131）被维基 API 429 限流，描述性
       UA `strata-webui/1.0` 返回 200。`WIKI_UA` 已改描述性，429 时退避 700ms 重试一次。
     ② **词越少越准**：完整长句会稀释命中。`wikiSearchBest()` 对"首词/前两词/全文"
       多形式（去重）× 语言（CJK 查询 zh+en 双语、否则仅 en）并行搜索，按标题去重合并。
     ③ 中文维基「恐怖旅舍」＝Hostel 主条目（含斯洛伐克/捷克抗议内容）；英文有
       "Hostel (2005 film)" / "Hostel (film series)" / "Hostel: Part II"。
   - **提示词**：`TOOL_HINT` 增加"Search with short keyword queries (a few key terms),
     not full sentences — results are far better on keywords."
   - **验证**：`test-search2.mjs`（单元，`WEBUI_NO_LISTEN=1` 导入 runTool 测 3 查询，
     确认影片条目排前、垃圾被滤）；`test-replay.mjs` 端到端回放「人皮客栈三部曲对捷克
     斯洛伐克的旅游业有没有影响?」——12 次工具调用、无错误、48s 产出 ~1700 字答案：
     纠正前提（捷克斯洛伐克 1993 已分裂）、区分捷克（拍摄地：卡罗维瓦利/克鲁姆洛夫/
     布拉格废弃医院）与斯洛伐克（故事背景地：布拉迪斯拉发）、引用维基 + screendaily、
     结论诚实（无可量化旅游拉动，主要是知名度/取景地话题 + 当地不满）。
   - 测试脚本：`test-search2.mjs`、`test-wiki2-5.mjs`（维基查询长度/UA 对照实验，
     结论已并入上文）。server.mjs 导出了 `wikiSearchBest/queryTokens/keepRelevant/
     relevanceScore/wikiKeywords/wikiResults` 供测试导入（无害，可保留）。
8. **语言漂移修复（纯中文输出，2026-12-16）**：qwen 在中文答案里会随机夹杂英文词
   （如"因电影 continued 吸引游客"）并偶用半角标点。新增 `LANGUAGE_HINT` 常量，经
   `appendSystemHint()` 注入 system 消息，**对所有请求生效**（不只工具模式），防重复
   注入、兼容 string 与多模态数组两种 content。要求：同语言作答、中文用纯中文不夹
   英文词、全角标点、通用地名中文化、专名/URL/代码保留原文。`appendSystemHint()`
   取代了原先仅在 useTools 时注入 TOOL_HINT 的旧逻辑。**验证**：`test-replay.mjs`
   回放同一问题，答案已纯中文（全角标点、人名中文化托马斯·加尔巴维/赫尔德霍娃、
   仅 BBC 与 URL 留拉丁字母），句中无英语漂移。

 9. **渲染层加固 + 毒样本回归测试**（2026-12-18）：
    - `md()` 加固：入口 `String(src ?? "").replace(/\u0000/g, "\uFFFD")`（NUL 字节
      会打断 NUL 哨兵 `\0C#\0`/`\0S#\0`/`\0I#\0` 的分隔，统一替换为 U+FFFD）；
      `pushImg` 对 url 转义 `&`→`&amp;`、`"`→`&quot;`（防属性截断注入）；最终
      哨兵回填正则加 `?? ""` 兜底。正文 HTML 全部转义是设计行为，勿"修"。
    - `test-render.mjs`（26 个用例全过）：从 app.js 标记之间抽取 `md()` 源码，
      单元毒样本（NUL、未闭合标签、`<script>`、畸形表格、svg/img 属性注入、
      空输入等）+ 真实历史冒烟（遍历 `%USERPROFILE%\.strata\data\chats\*.json`
      全部消息跑 `md()`，断言不抛异常、无残留哨兵）。
    - 运行：`F:\Strata\node\node.exe test-render.mjs`。改 `md()` 后必跑。
10. **大会话虚拟化**（2026-12-18，8.8MB/108 条会话实测）：
    - `renderChat()` 只渲染最近 `RENDER_BATCH = 40` 条，顶部放 `.load-older`
      按钮（"加载更早的消息（还有 N 条）"）；`loadOlder()` 一次前插 40 条。
    - **状态按会话 id 持久**（`renderedFor` 存 chat id 而非对象引用）：SSE 实时
      同步会换掉 session 对象，已加载的批次必须存活（`renderChat` 里
      `renderedCount = Math.max(renderedCount, RENDER_BATCH)` 且仅 id 变化才清零）。
    - **滚动锚定**（`loadOlder()`）：前插后 `scrollHeight` 增大 delta；普通情形
      `target = beforeTop + delta` 保持视口内容不动；例外——点击时滚动已在顶部
      （`beforeTop <= barH + 48`，刚打开会话的常规流程）则跳到 `delta - viewH`
      （新批次底部），让用户真的看到刚加载的内容。桌面（内滚 `chatScroll`）与
      手机（窗口滚动）双路径，`innerScrolling()` 判定。
    - `openChat(id, keepScroll)`：SSE 触发的重渲染传 `keepScroll=true`，用户不在
      底部（`prevGap > 80`）时保持阅读位置，不被实时同步拽回底部。
    - 桌面 1280 与手机 390×844 均已端到端验证：首屏只渲染 40 条 + 按钮、两次
      点击全部加载（108 条）、按钮计数 68→28→消失、锚定与 SSE 存活均正常。
11. **PWA（可安装 + 离线壳）**（2026-12-18）：
    - `public/manifest.webmanifest`：standalone、zh-CN、theme/background
      `#0e1113`、三图标（192/512/maskable-512）。图标由 `make-icons.mjs`
      生成（零依赖：node:zlib + 手写 PNG 编码器；SDF 圆角矩形 + 2×2 超采样
      抗锯齿，复刻 strata-mark-dark.svg 三横条于 #0e1113 底）。改品牌色后
      重跑该脚本即可再生。
    - `public/sw.js`：**network-first**（服务器静态资源本就 no-store，网络为
      真相源，缓存仅作离线兜底）；install 预缓存 7 个壳条目，activate 清旧
      缓存；**API/SSE/qr.svg/gen 一律直通不拦截**（仅拦 GET + 同源 +
      navigate 或静态扩展名）。改壳后 bump `VERSION` 使缓存失效。
    - index.html：manifest 链接 + apple-touch-icon + apple meta；load 时注册
      sw.js（http 非 localhost 非安全上下文，静默 no-op）。
    - 顶栏 `#btnInstall`「安装到主屏幕」按钮：手机宽度布局（≤899px，与移动端
      CSS 同断点）常显、standalone 模式隐藏；桌面仅 beforeinstallprompt 触发
      才显示。点击有事件时 prompt()，无事件（多数手机浏览器不发）时 toast
      指引浏览器菜单；appinstalled 后隐藏。桌面 1280 / 手机 390 顶栏实测不溢出。
    - 手机顶栏 `#btnNewMobile` 新对话图标按钮（仅 ≤899px 显示，与抽屉里
      `#btnNew` 共用 `startNewChat()`；桌面 min-width:900px 隐藏，侧栏本就有
      大按钮）。为容纳五个图标：移动端 `.st-header` gap 8 / padding 12，
      ≤400px 品牌 lockup 缩到 96px（!important 覆盖内联宽度）。390 实测
      五按钮齐、无溢出裁切；桌面 1280 实测不受影响。
     - 排障：MIUI/HyperOS「弹框确认后图标没出现」多为系统默认拒绝浏览器的
       「桌面快捷方式」权限：长按浏览器图标 → 应用信息 → 权限管理 → 其他权限
       → 桌面快捷方式 → 始终允许，再重试；第二个「自动添加/拖放」确认框关掉
       也会取消放置。
    - server.mjs MIME 表加 `.webmanifest` → `application/manifest+json`；
      加 `.crt` → `application/x-x509-ca-cert`，并加路由 `GET /server.crt`
      （别名 `/ca.crt`）下发自签 CA：手机下载后安装为 CA 证书（MIUI：设置 →
      密码与安全 → 系统安全 → 加密与凭据 → 从存储安装证书 → CA 证书），
      https 变全信任后 PWA 安装提示不再因证书报错。证书本身 CA:TRUE、
      SAN 含局域网 IP（openssl req -x509 -addext 生成，重启不变）。
    - 实测：manifest/sw/三图标均 200 且 MIME 正确；浏览器 SW registered +
      activated、缓存 7 条；**杀服务器 + 杀看门狗**后重载页面，完整 UI 从缓存
      渲染（API 显示 – / –，符合预期）；恢复后 SSE/会话列表正常重连。
    - 手机安装：Chrome 打开 https://ip:18443（自签证书首次选"继续访问"）→
      菜单"添加到主屏幕"或自动安装提示；安装后离线可显示壳。
    12. **会话抽屉易用性**（2026-12-18）：抽屉关闭按钮原为纯图标 ✕，与每行
        「删除」的 ✕ 极易混淆（且删除无确认，误触即丢会话）。改：
        `#btnConvClose` 改为图标 + 「关闭」文字的普通按钮（≥900px 隐藏，
        桌面侧栏本不需要）；行内 `.del` 改危险色 `--st-danger-text`，与
        「关闭」区分；删除加 `confirm()` 确认；另加 document 级捕获点击兜底：
        部分手机 WebView 对 fixed scrim 命中不可靠（吞点击不关闭），点击
        `#convDrawer/#settingsDrawer/#btnMenu/#btnSettings/#btnMore` 之外
        关闭双抽屉。390 实测：关闭按钮、点外部、点会话行三条路径均正常；
        桌面 1280 不变。
    13. **Tailscale 外网访问**（2026-12-18）：winget 装 Tailscale.Tailscale，
        Microsoft 账号登录（节点名 mtv，本机 100.95.164.44）。server.mjs 新增
        `tailscaleIp()` 与 `certCoversNames()`：启动时若证书 SAN 未覆盖当前全部
        网卡地址（含 Tailscale IP，Set 去重）则自动重生成证书——换网络/装
        Tailscale 后重启服务即自愈，无需手动 openssl。实测 18000、
        127.0.0.1:18443、100.95.164.44:18443 均 200。
        注意：证书一旦重生成，手机旧 CA 信任失效，需重新下载 `/server.crt`
        安装一次。手机侧：装 Tailscale App 登同一账号后访问
        https://100.95.164.44:18443（外网、关 Wi-Fi 亦可）。
        防火墙坑：「Node.js JavaScript Runtime」入站规则原本只覆盖 Public
        （以太网），而 Tailscale 虚拟网卡属 Private → 局域网能连、虚拟局域网
        被 BlockInbound 拦。已 `Set-NetFirewallRule -Profile Any` 修复；
        换机器/重装系统时记得检查此规则覆盖全部 Profile。
    14. **平板横屏侧栏被压扁**（2026-12-18）：host.css 自带
        `@media(max-width:1279px)` 把 `.app` 第一列改成 64px（桌面版靠宿主
        JS 把导航切成图标轨；本页面不加载宿主 JS）→ 900–1279px（平板横屏）
        侧栏被压成 64px 细条、行标题/按钮裁切。修复：app.css 加
        `@media (min-width:900px) and (max-width:1279px)` 覆盖回 268px。
        华为浏览器 / Kimi 浏览器横屏报障；修复后待复测。
    15. **华为平板第二轮（2026-12-18，真机复测通过）**：
        - 语音：平板浏览器厂商语音服务连不上报错后，回退"录音 →
          POST /api/stt（faster-whisper small，CPU int8）"。app.js 现在对
          not-allowed / audio-capture 之外的**任何**错误码都走该回退
          （原先只认 network / service-not-allowed / unknown 三种）。
        - manifest 横竖屏：server.mjs 按 User-Agent 动态下发
          manifest.webmanifest——手机 UA（Android…Mobile / iOS）保留
          `"orientation": "portrait"`，平板/桌面 UA 删除该键，安装后的
          独立窗口随屏幕方向自由旋转；K80 浏览与已装 PWA 不受影响。
        - 平板横屏左栏可收起：顶栏面板按钮切 `.app[data-nav-closed]`，
          第一列 268px ↔ 0（裁剪不回流）；按钮实底+边框加粗显眼；
          收起时顶栏显示"新对话"图标（#btnNewMobile 在 900–1279 放开）。
        - 华为 PWA 外壳顶部仍带浏览器条：app.js 的 pwaChromeFallback 在
          standalone/触屏平板且 outerHeight-innerHeight>60 时
          requestFullscreen 收回该条；首次触摸补一次手势请求；用户手动
          退出全屏后本会话（sessionStorage strata-fs-off）不再强制。
        - 服务 worker 版本现为 strata-shell-v7；此后每改一次外壳文件
          （sw 缓存壳：index/app.css/app.js）需同步 bump VERSION。
    16. **渲染毒样本修复（2026-12-18，SW v9）**：
        - 症状：某会话移动端只显示第一条用户消息、桌面端正常，曾被
          误判为"不同步"。实为 renderChat 在第 2 条消息崩溃：某工具
          结果只有 url+snippet、没有 title，toolBlock 的 esc(r.title)
          对 undefined 调 .replace 抛 TypeError，整轮渲染中断。
        - 修复：esc() 根部兜底 String(s == null ? "" : s)；toolBlock
          标题回退 r.title || r.url || "链接"、href 回退 "#"。
        - 教训：桌面端与 webui 是两套渲染器，"一端好一端坏"先查控制台
          报错再查同步；test-render.mjs 已加该毒样本（28/28）。
    17. **合并路线图（2026-12-18）**：应用户要求把脑图（开发历程）与
        路线图（时间表）并成一张图：public/roadmap.svg 现为合并版
        （上=gen-mindmap.mjs 产物内联，下=浅色时间表段），生成脚本
        gen-merged.mjs；重跑顺序：gen-mindmap.mjs → gen-merged.mjs。
        注意：嵌套 <svg> 在部分查看器渲染不稳，合并版用 <g> 内联。
    18. **HEIC 上传修复（2026-12-18，SW v10）**：手机相册给的是 HEIC，
        Chrome（桌面+安卓）解不了 → 缩略图碎图标、视觉模型吃垃圾（空回复）。
        修复：server.mjs 新增 POST /api/img-convert（ffmpeg 候选路径：
        $FFMPEG_PATH / PATH / VideoCaptioner 内置 / bin/；本机命中
        %LOCALAPPDATA%\VideoCaptioner\resource\bin\ffmpeg.exe；filter 里的
        逗号要转义 scale=min(1600\,iw):-2）；app.js 上传时嗅探 magic
        （png/jpeg/gif/webp 直存，ftyp 盒走转换）；已存聊天里的 HEIC 用
        一次性脚本换成 JPEG（raw 文本替换 base64，保留其余字节）。
        注意：ffmpeg 的 filtergraph 逗号是分隔符，argv 传入也要 \, 转义。
    19. **公式渲染（2026-12-18，SW v11）**：webui 此前没有任何公式渲染器，
        $$…$$ 在桌面/移动都显示原文（桌面客户端是原生渲染所以看不出问题）。
        方案：KaTeX 0.16.22 直接 vendor 进 public/vendor/katex/（min.js、
        min.css、20 个 woff2 字体，jsdelivr 下载，零 npm 依赖）；index.html
        引 css+js；app.js md() 在 esc 之前抽公式占位（$$…$$/\\[…\\] 显示、
        \\(…\\)/行内 $…$ 紧边启发式防货币误伤），末尾 NULCH M 分支用
        katex.renderToString 回填，katex 缺失时退化为 <code> 原文。
        sw.js SHELL 加了 katex js/css（字体按需缓存）。重跑 test-render 28/28。
    20. **旧聊天坏图致整条请求 400（2026-12-18）**：移动端发新消息后回复空、
        弹错。根因：旧消息里仍存着标成 image/png 的 HEIC（ftyp 魔数），客户端
        每次把全history 重发，引擎（PIL）读不了就 400 "the image could not be
        read"，整轮回复被杀（durationMs≈200 即特征）。修复两层：
        a) server.mjs 加 sanitizeImageParts()：/api/chat 转发前对每个 image_url
           嗅探魔数（png/jpeg/gif/webp 之外），用 convertToJpeg()（从
           /api/img-convert 抽出的公共函数）现转 JPEG；转不动则降级为文本
           "[image skipped: unsupported format]"。旧数据不再炸整条会话。
        b) repair-heic.mjs 一次性把存量聊天里的坏图转成 JPEG 原地写回（bump rev）。
        验证：含坏图的 history 重放从 400 变为正常流式中文回复。
    21. **移动端浏览漂移/不跟随新回答（2026-12-18，SW v13）**：三层修复。
        a) 流式渲染 rAF 合并（queueStreamRender）：同一动画帧只 innerHTML 一次
           + 按需贴底，去掉逐 token 重绘造成的抖动。
        b) 意图式贴底 followBottom：离底 <90px 自动武装；向上滚累计 >60px 解除；
           回到底部 FAB、发送消息、进入会话（开聊默认贴底）重新武装；
           renderChat(opts.toBottom) 重建时 follow 开则贴底、关则按 keep.top
           恢复阅读位（Math.min 夹到当时的 max）。
        c) 漂移根因：晚到内容（图片异步解码、思考块展开、惰性历史）在贴底之后
           撑高内容盒，已贴底的视图随之漂到半页。chatEl 挂 ResizeObserver：
           内容盒尺寸变化且 follow 武装时重新 scrollBottomNow，未武装不打扰。
           图片尺寸缓存 IMG_DIMS 并回写消息 w/h，预占 aspect-ratio 防跳变。
        验证（浏览器 title 插桩 F/t/m/g，验完已删）：开聊贴底 g0；流中贴底；
        流中 PageUp 解除 F0 且连采两帧 t 不变（不被拖走）；点回到底部 F1 g0。
        test-render 28/28；node --check 通过。
    22. **桌面端看不到移动端上传的图片（2026-12-19）**：根因是两端数据模型不
        同。桌面 UI 只认 message.photos[{id,name}]，id 从设备本地 IndexedDB
        （strata-photos 库）解析字节；webui 客户端存的是内联 images[{dataUrl}]，
        桌面端从不读该字段，故手机传的图在桌面端不显示。修复三处：
        a) server.mjs ensurePhotos()：PUT /api/chats/:id 转发前，对「有 images
           无 photos」的消息逐张登记到 host 上传库（POST /api/chat/upload，
           png/jpeg/webp 且 ≤6MB 直存，否则 convertToJpeg 转码），把返回的
           {id,name} 镜像进 photos；images 保留供手机端继续用。幂等，已有
           photos 的消息跳过。注意 body 变量须为 let（重赋值）。
        b) 桌面 bundle 补丁（F:\Strata\host\dist\assets\index-BoL6yFPE.js，
           备份 .bak-20261219）：Ww() 在 IndexedDB 未命中时不再直接抛错，
           改为 fetch /api/chat/upload/<id> 回源取 blob（host 同源于桌面 UI，
           相对路径即可）。**桌面端更新会覆盖此补丁，需重打**；改完须重启
           Strata 桌面端才生效（webview 缓存）。
        c) migrate-photos.mjs 一次性迁移：遍历聊天，对需迁移者带
           x-strata-base-rev 重 PUT 触发 a)。本次 migrated=9 skipped=52
           failed=0。
        验证：新 PUT 产生 photos 且 GET /api/chat/upload/<id> 200 image/jpeg
        （host 为动态端口，非 18500；18500 是引擎，只答 /health）；抽查
        w_mxt60oc72al2ug 三张图均有 photos 且回源 200。
    23. **移动端问题栏补齐操作按钮（2026-12-19）**：桌面端用户消息气泡下有
        「时间 + 复制/重新生成/引用/分支」页脚，webui 的 makeMsg() 此前只给
        assistant 建 .st-msg__meta。现 user 消息也建页脚：相对时间
        （timeEl()，刚刚/Nm前/Nh前/M/D，title 全日期）+ 复制（msgText 原文）
        + 引用（把原文填回输入框）。样式复用 host.css 既有规则：
        .st-msg--user .st-msg__meta 在 @media(hover:none) 常显，触屏即可见；
        桌面 hover 设备仍悬停显示。assistant 页脚顺带补了时间。SW 升 v14。
        验证：手机视口（390x844）用户气泡下出现「9m前」页脚，渲染无报错。
    24. **桌面端回答不显图文并茂（2026-12-19）**：桌面 bundle 的 markdown 图片
        分类器 y2() 只把 `data:image/(png|jpe?g|webp|gif);base64` 与
        `/api/files/raw?` 当图片，远程 https 图片链接（wikimedia/getty/inquirer
        等）全落 link 分支只显示成文字链接；```svg 围栏也只渲染成代码块。补丁
        （同 bundle，备份 .bak2-20261219，五处锚点各命中一次）：
        a) g2 的 data 正则补 `svg+xml`；
        b) y2 的 https 分支改为：扩展名 png/jpe?g/webp/gif/svg（允许 ?# 后缀）
           或路径含 /gen/ → img；相对 /gen/ 路径前缀 http://127.0.0.1:18000
           （webui 服务器，server.mjs 固定端口）；
        c) Zh() 的 img 加 onError：加载失败改走 webui /imgproxy?url= 兜底
           （已在 imgproxy 上则跳过，防循环）；
        d) Rx() 围栏处理加分支：language 为 svg/xml 且内容含 <svg → 经
           __ssvg 消毒（去 script/on* 属性/javascript: URL）后
           dangerouslySetInnerHTML 内联插入；
        e) const Rx 前注入 function __ssvg。
        验证：node --check（ESM）通过；y2() 逻辑单测 10/10 正确（wiki thumb/
        getty/inquirer→img、维基页面→link、/gen/→前缀 img、svg data→img）。
        同 22：桌面端更新会覆盖补丁需重打；改完须重启 Strata 桌面端才生效。
        **跟进（2026-12-19，用户截图桌面仍显链接）**：桌面 webview 对 asset 有
        `max-age=3600` 磁盘缓存，旧 bundle 残留。再修两处：
        f) Zh() 的 `![alt](url)` 分支：y2 返回 link 的一律提升为 img（与移动端
           md() 语义一致，`!` 语法即声明图片；无扩展名远程图也不再漏）；
        g) 缓存绕过：补丁后 bundle 另存新名 `index-ImG0n2wP.js`，index.html
           （no-store）改指向它，旧名旧内容留在原地无害。node --check 通过，
           新 asset 200。**桌面端更新会同时覆盖 index.html 与 asset**，更新后
           需重打 f)–e) 并重新起新名。
        **v1.0.81 更新后重打（2026-12-19 凌晨）**：用户更新桌面端（修「卡连接
        本地引擎」）覆盖全部补丁，新 bundle `index-CBZdFICT.js`（备份
        .bak-prepatch）。新版变量名映射（重打时按此找锚点）：Ww→tS（IndexedDB
        未命中回源 /api/chat/upload/<id>）、y2→j2、g2→S2、Zh→Wh、Rx→Ux、
        T2→R2、Kp→Zp。七处锚点各命中一次重打 a)–f) + 22b，另存
        `index-ImG0n2wP2.js` 并改 index.html 指向；node --check 通过、asset 200。
        **回滚脚本 `desktop-rollback.ps1`**（同目录）：`-Off` 把 index.html
        指回原版 `index-CBZdFICT.js`，`-On` 指回补丁版 `index-ImG0n2wP2.js`，
        无参数列出现有 bundle。只改 index.html 的 script 引用，不碰引擎/聊天/
        上传；Windows PowerShell 5.1 实测往返通过。桌面端卡死时可在本机终端
        执行回滚再重启桌面排查：-Off 仍卡 = 与补丁无关（引擎/桌面端问题）。
        **v0.1.84 复现（2026-12-19 2:06）**：-Off 原版同样卡「正在连接本地
        引擎…」，坐实与补丁无关（引擎/桌面端生命周期问题，引擎进程半死或
        模型加载慢）。新增 **`strata-restart.ps1`**（同目录）：按命令行匹配
        杀 strata-desktop / host index.mjs / python serve.server / shapes
        engine 进程（不碰 webui server.mjs 与 ollama），等 3 秒后重新拉起
        桌面端；2:07 实测杀旧拉新成功、engine `loaded:true`。处置顺序：卡住
        先跑 strata-restart.ps1，再考虑 -Off 排查。
         **最终态（2026-12-19 清理后）**：用户决定放弃桌面端修改，清理补丁
         工件，桌面端跑纯原版。重要发现：**桌面端每次启动会重新解包覆盖
         dist**（index.html 与 index-CBZdFICT.js 恢复原版、删除的 stock 文件
         重建；包外多余文件保留）→ 任何改 index.html 的操作须在桌面端启动后
         执行，且下次启动即被还原。回滚功能保留：`desktop-rollback.ps1` 重建，
         默认 -Off=`index-CBZdFICT.js`（原版）/-On=`index-CBZdFICT-patched.js`
         （补丁版），无参数列 bundle；切换后需重启桌面端生效。原版另存
         `index-CBZdFICT-orig.js` 作基线；`patch-desktop.mjs` 可对任意 stock
         bundle 重打七处锚点（`node patch-desktop.mjs <stock.js> <out.js>`，
         锚点须各命中一次否则中止），产物 node --check 通过。卡「正在连接本地
         引擎…」与 bundle 无关（原版同样卡），处置＝strata-restart.ps1。
         **保活兜底（2026-12-19）**：watchdog.ps1 加单实例互斥（Global\StrataWebUI-Watchdog，
         第二实例秒退）与循环 try/catch；计划任务 StrataWebUI-Watchdog（schtasks /SC MINUTE /MO 2）
         每 5 分钟确保看门狗存活（2 分钟太密，12-19 放宽），登录目录 vbs 负责登录即启。效果：打开桌面端且引擎就绪后
         web 自动拉起；web 进程崩溃自动重拉；引擎离线 >120 秒自动停 web。
         计划任务的 /TR 用 wscript.exe + watchdog-launch.vbs（wscript 不分配控制台，
         避免 Win11 默认终端 WindowsTerminal 每 2 分钟弹一个终端窗口）；
         已端到端验证：杀掉看门狗后下一分钟边界自动复活。         2026-12-19 起本目录为 git 仓库（main，首提交 06a4823；.gitignore 排除 models/ 与 *.log），改动后记得提交。
    25. **雷霆会话移动端底部冻结（2026-12-20，SW v15）**：手机打开该会话贴底后拉不上去。移动端整文档滚动，内容尺寸变化时 ResizeObserver 重贴底 + live-sync openChat 重建落在 80px 底缘带内也贴底，两路都和手指拖动打架；且 90px 重武装带内每被重置一次 upAccum 就清零，followBottom 永不解除，视图像被橡皮筋拉回底部。修复（app.js，提交 f9ee144）：
        a) 新增 userNavAt：滚轮上滚 >4px 或手指拖动 >20px 即打时间戳；
        b) 触摸下拉 >20px 立即解除 followBottom（手指意图优先于滚轮迟滞带）；
        c) userNavAt <1200ms 时 RO 重贴底让路；
        d) live-sync openChat 在活动手势中（<1500ms）即使在 80px 带内也保持阅读位；
        e) 发送/回到底部 FAB 复位 userNavAt，保证新输出照常贴底。
        验证：node --check 通过；390x844 视口开聊贴底、上拉 2000px 保持、回到底部 FAB 重贴底、无控制台报错。
    26. **web_fetch 无总超时致永久卡住（2026-12-20）**：「掘金阵容薪金」会话里 web_fetch 调 basketball.realgm.com 失败后工具块一直 running、无超时。排查：web_fetch 直连 fetch（20s）与 jina 代理（30s）均有超时，但内置浏览器阶段 browserScrape 无总限时——页面卡死时每次 CDP Runtime.evaluate 都等满 20s 超时，readyState 重试循环 60 次、复读循环 9 次、solveCloudflare 两组 24 次循环，总时长放大到数分钟，前端只能干等。修复（server.mjs）：a) 新增 withTimeout(p,ms,msg) 竞态助手；b) browserScrape 加默认 50s 硬上限，各轮询循环（启动/找目标/页面加载/复读/移屏重试）头部检查 Date.now()>end 提前退出，cleanup 及时杀浏览器；c) 两处 solveCloudflare 单独限 15s；d) web_fetch 浏览器阶段再套 55s backstop race，超时落入 jina reader。最坏总时长 20+55+30≈105s，之后给模型明确错误文本。实测：runTool('web_fetch', realgm roster-turnover) 58s 返回真实内容（error=false）。回归测试 `node test-realgm-timeout.mjs`。服务器已由看门狗自动重启加载新代码（13:58，pid 37124）。

    27. **移动端看不到 write 工具生成的 HTML 页面（2026-12-21，SW v16）**：「本赛季十大 NBA 高薪低能球员排行榜」会话里，桌面端用 write 工具把整页 HTML 存到工作区，移动端 web 只显示一行折叠的工具条，看不到页面（移动端没有桌面端的预览通道，工具块只渲染摘要）。修复（app.js / app.css / sw.js，提交 09fa67d）：write 的 args.content 本身随消息持久化，toolBlock 对 state=done 且 file_path 以 .html/.htm 结尾的 write 渲染内联预览卡——sandbox iframe（srcdoc 注入整页内容，高 420px）+ 文件名工具条 +「新标签打开」按钮（blob URL，60s 后 revoke）；含 HTML 页的工具组（toolGroupBlock）自动展开。旧会话回溯生效（页面内容已在存档的工具 args 里）。sw.js 升 strata-shell-v16。静态文件无需重启服务，手机刷新页面即可。验证：移动端 390x844 实测两处 write 工具块均自动展开并显示预览卡；提取该会话 messages[21] 的 write args.content（17841 字符）独立打开渲染完整（标题、三张速览卡、溢价/盈余条形图、黑红榜 Top20 表格、同队反差区齐全），页面无控制台报错。注意：设计审计截图偶发整屏空白为捕获伪影（不含应用头/输入栏），以 DOM 结构 + 控制台无报错为准；index.html 的隐藏 lightbox <img alt=放大查看> 会被审计报 broken image，属既有误报。

    28. **工具组自动展开炸屏 + 移动端排版被挤出（2026-12-21，SW v17）**：同一 NBA 会话里，v16 的自动展开让 34 行工具组默认全开，移动端整屏被工具行淹没；且预览卡文件名条 `.html-prev__name` 作为 flex 子项缺 `min-width:0`，长文件名把消息列撑得比视口还宽，移动端正文右侧被裁切。修复（app.js / app.css / sw.js，提交 5f16b78）：a) toolGroupBlock 去掉强制 `d.open=true`，组保持「使用了 N 个工具」折叠细条；b) 新增 htmlPreviewStrip()，多工具消息把 done 的 write HTML 页抽成独立预览卡放在组后面，页面仍免点按可见；c) live 流式路径 refreshToolGroup 同步重建组与预览条；d) 预览 iframe 的 srcdoc 改 IntersectionObserver 懒加载，首次可见才注入并 disconnect，长会话不再一次性解析全部页面；e) `.html-prev__name` 加 `flex:1 1 auto; min-width:0`、`.html-prev__frame` 加 `max-width:100%` 消除水平溢出；sw.js 升 strata-shell-v17。单工具消息仍走 toolBlock 自动展开预览不变。验证：390x844 实测组默认折叠、预览卡独立显示在组下方且 iframe 内容正常加载，设计审计文档宽 390 无水平溢出；注意折叠态下 snapshot 列出的工具行是 skipped content 的占位盒，真实可见文本流为「使用了 34 个工具 → 预览条 → 正文」。

    29. **移动端看不到球员头像（维基远程链接被墙）（2026-12-21）**：NBA 图文页的头像全是 `thumb.wikimedia.org` 远程链接（37 个），桌面端取得到、手机端网络取不到，移动端预览卡里只剩首字母占位。修复（纯数据层，无代码改动）：a) 桌面端把 37 个头像全部下载、缩略路径 330px→160px 降体积后 base64 内嵌进页面（`data:image`，零外部依赖、离线可看），工作区 `nba-2026-27-contracts-compare.html` 28KB→2.1MB；b) 聊天存档 `w_mxwp00xd32m4d5.json` 里 3 个 done 的 write 工具 args.content 同步更新（文件增到约 7.1MB，属正常）。验证：390x844 重载后组折叠、预览卡 iframe 加载、设计审计无新增破图（仅既有对比度/隐藏 lightbox 误报）；data:image 计数 37、远程维基链接 0。注意：桌面应用若仍开着该会话，保存时可能用内存旧档覆盖写回，移动端会退回无头像版——切走再切回或重启桌面应用即重载。

    30. **移动端分享对话成长图 / PDF（2026-12-21，SW v18）**：痛点是移动端想把对话输出保存成图片长图或 PDF，系统截图截不全、打印排版全坏。新增服务端导出：a) server.mjs + app.js 新增 ?export=<chatId> 导出模式——headless Chrome/Edge（复用 browserScrape 的 CDP 模式）打开剥掉全部应用外壳、强制浅色、全量渲染整会话，页面以 window.__EXPORT_READY__ 握手后服务端出图；b) 新增 /export.png 与 /export.pdf 路由；长图固定 780px 宽，超过 16000px 的会话按竖块分片捕获（每块 ≤16000、scale 1），用自研零依赖 PNG 解码器（zlib inflate + 5 种 filter 还原）拼回单张完整长图，突破 Chrome 单帧 ~16384px 纹理上限；短会话单帧 2 倍缩放保清晰；PDF 走 printToPDF A4 竖版（43k px 会话实测 28 页）；c) 客户端头部加「导出长图 / 导出 PDF」两按钮，iOS 防弹窗拦截改为同步开空白页再 blob 替换；≤400px 窄屏隐藏品牌 lockup 让七个按钮全进屏（实测最右缘 378 < 390）；d) 关键坑：host.css 的 .st-msg{content-visibility:auto} 让视口外消息在 headless 截图里永不绘制（整页空白、只占 120px 占位），导出模式必须强制 content-visibility:visible；导出模式下预览 iframe 用 allow-same-origin sandbox，服务端再把每帧撑到真实内容高。验证：w_mxwp00xd32m4d5（7.1MB NBA 会话）长图 780x43270，顶/中/底三段目检完整无接缝、内嵌预览页渲染正常；PDF 28 页；390px 头部按钮全可见。注意：改 server.mjs 必须重启服务才生效；改静态文件无需重启。

    31. **导出改为单条回答分享，顶栏恢复原样（2026-12-21，SW v19）**：#30 的整页导出按钮放在顶栏不合理——分享需求是"把某一条回答存成图/PDF 发出去"。改动：a) 顶栏移除两个导出按钮，恢复原布局；b) 每条 assistant 回答的底部操作区（复制按钮旁）新增「分享为长图 / 分享为 PDF」两个图标按钮，点击只栅格化该条回答（含其工具组与内嵌预览卡），不再导出整会话；c) 导出协议扩展：/export.png|pdf 增加可选 &msg=<index> 参数，客户端在点击时以 session.messages.indexOf(msg) 解析索引（闭包持有消息对象引用，重渲染后仍有效），服务端把 msg 透传给导出页；d) app.js 导出模式新增单消息分支：?export=<id>&msg=<idx> 只渲染 export-head + 该条消息后立即 markExportReady，跳过虚拟化与 load-older。验证：w_mxwp00xd32m4d5 msg=27 单条长图 1560x7358（含红黑对照表与头像，顶部目检完整）、单条 PDF 7 页；顶栏仅剩原有按钮。注意：桌面端 App 与网页端共享同一会话存储，索引以服务端文件为准。

    32. **导出降噪提清：去掉过程灰条与页脚、裁掉尾部空白、3x 栅格（2026-12-21，SW v20）**：用户反馈单条回答长图"多余元素多、不够清晰"。定位：灰条=「思考过 / 使用了 N 个工具」的 .st-collapse，页脚=模型 id+时间 .st-msg__meta，尾部空白=页面级 padding（按 document.scrollHeight 量高多截了一段）。改动：a) 导出模式隐藏 .st-collapse 与 .st-msg__meta（.html-strip 预览卡属于内容，保留）；b) exportCapture 高度改为量 .chat__inner 底边 +24px 边距，不再按整页 scrollHeight；c) 短会话单次截图 scale 提到 3x（16384 纹理上限内自适应），长会话分块改 2x（TILE 8000 CSS px = 16000 设备 px/块）；d) SW v20。验证：詹姆斯回答 2340×9357，头卡直接接正文、尾部止于参考来源、无页脚无空白；长会话整页 1560×81756 拼接正常。

    33. **分享图改移动端排版：导出视口 780→420（2026-12-21）**：用户反馈分享图排版偏桌面端、移动端看着不友好——根因是导出栅格按 780 CSS px 渲染（桌面排版），手机上缩到 ~400px 显示时字号相对减半、行距显密。改法：exportCapture 的 W 改为 420，触发 app.css ≤640px 的移动端样式（助手回复平铺无卡片、段距/列表距放宽），分享图与手机屏上看到的排版 1:1；移动端布局更高，长会话高度上限 60000→120000（NBA 会话实测 60003，未截断）。验证：詹姆斯回答 1260×11151（420×3x），头卡/正文比例与手机一致；长会话 840×120006 拼接正常。PDF 仍走 A4 桌面宽度，不受影响。

    34. **移动端 HTML 预览 iframe 自动撑高，长截图可整页捕获（2026-12-21）**：手机系统截屏/长截图只拼外层文档，预览 iframe 固定 420px 内部滚动导致只能截到首屏。改法：非导出模式的 srcdoc 注入高度上报桥接脚本（postMessage 上报 scrollHeight，opaque sandbox 下亦有效），移动端（≤640px）据此把 iframe 撑到整页高度（上限 30000），整页进入文档流，长截图可完整拼接；桌面端保持 420px 紧凑框不变。折叠工具组内的预览保持懒加载，展开时 IO 触发后同样撑高。SW v21。验证：headless 390×844 下条带预览框撑高至 6518px，桥接与监听正常。

## 6. 验证方法

```
F:\Strata\node\node.exe --check server.mjs
F:\Strata\node\node.exe test-fit.mjs    # 期望：status 200、完整中文长答案
F:\Strata\node\node.exe test-fit2.mjs   # 期望：status 200、engine error (none)
F:\Strata\node\node.exe test-search2.mjs # 期望：3 查询均返回相关维基/web 结果、垃圾被滤
F:\Strata\node\node.exe test-replay.mjs  # 期望：活服务器回放，工具调用正常、无 XML 泄漏
F:\Strata\node\node.exe --check public/app.js
F:\Strata\node\node.exe test-render.mjs # 期望：26/26 通过（md() 毒样本 + 真实历史冒烟）
F:\Strata\node\node.exe make-icons.mjs  # 再生 PWA 图标（改品牌色后跑）
F:\Strata\node\node.exe --check public/sw.js
```

## 7. 现状与可改进项

- 服务器应以后台 job 常驻；当前运行中（看门狗管理）。
- 无已知未修 bug。可选改进：
  - **API 搜索（2026-12-16 已实现，多提供商已配置验证）**：`getSearch()` 支持
    `exa` / `tavily` / `brave` / `perplexity` / `deepseek`（exa/perplexity 走共享
    web-search-keyed.mjs；tavily/brave/deepseek 在 server.mjs 内联）。配置在
    `llm-webui/search-config.json`（`{"provider":"...","key":"..."}`，webui 本地、
    防桌面端回写覆盖）> 桌面 state.json 的 `agentTools.search` > 无密钥 DDG+Bing。
    每次搜索实时重读，改 `provider` 字段即可切换、无需重启。维基并行源不受影响；
    keyed 结果跳过 Bing 兜底（isKeyedSearch）。
    **免费性**：Tavily 真正免卡免费（~1000 credits/月，已验证）；Exa 注册送免费
    credits（质量最好、最快，但免费额度是否按月/是否免卡请以 dashboard 为准）；
    Brave 现需绑卡（~$5/月）故非真免费。验证脚本 `test-keyed.mjs`（假 key 测降级）。
    **三家实测对比（同一「人皮客栈」问题回放）**：Exa 最佳——29s、6 次工具调用、
    来源最丰富权威（BBC、radio.cz、捷克电影委员会、SME 日报、官方旅游局）；Tavily
    次之——151s、来源较好（movie-locations、expats.cz）；无密钥路径最弱。
    **当前 search-config.json 设为 exa**（Tavily key 仍有效，改 provider 即切回）。
    可选增强：让 getSearch() 并行查 exa+tavily 取并集（最大覆盖+冗余），需改代码。
  - 旧正文用「摘要」替代硬截断；
  - 手机上下文计量条显示压缩后占用；
  - 多模型切换 UI（已有 modelSel，但后端固定单引擎）。
- **本轮路线图（2026-12-18）**：① 渲染层加固 + 回归测试（已做，§5.9）；
  ② 大会话虚拟化（已做，§5.10）；③ PWA（已做，§5.11）；④ 会话管理
  （重命名/删除/搜索）；⑤ webui 鉴权 token（现仅靠局域网隔离）。④⑤ 用户
  明确推迟，未动代码。

**2026-12-19 追加（保活完成 + 待办 backlog）**：自动拉起/保活三件套已落地并验证（watchdog 互斥+try/catch、
计划任务每 5 分钟兜底、wscript 启动无终端窗口、git 仓库首提交 06a4823）。
用户明确"将来再说"的候选项：① PWA 完善（断网消息排队、安装提示、更新提示、缓存补漏）；
② 桌面端自动补丁（保守版：只改 index.html 引用行+开关+日志，目前默认 stock 手动切换）；
③ test-*.mjs 合并冒烟入口。现状桌面端=stock，补丁版在磁盘待命（desktop-rollback.ps1）。

**2026-12-19 ׷�ӣ��ɾ��汸�ݣ�**������ `clean-snapshot` ��֧���¶����ύ 6705b6c��91 �ļ������ڶ�������search-config.json �� Exa key �ÿգ��޳� last-answer.txt��gen/��dev-log.*��dev-record-full.*��server.key����д��÷�֧ .gitignore����main ��֧����������ʷ�뱾�� key������Ӱ�졣���� `llm-webui-backup-2026-12-19.bundle` ���滻Ϊ�ɾ��棨1.29MB������ clean-snapshot��verify ͨ���������뷽ʽ���䣺`git clone <bundle> llm-webui`������������� search key �������� HTTPS ֤�飨server.key δ������

**2026-12-21 追加（移动端空回答修复，devlog #26）**：移动端「埃及的五分钱大饼」两次空回答的根因：web_image 返回的 188KB 内嵌 base64 图被存入聊天记录并随追问完整重发，提示词达 148,051 tokens 超引擎上限 131,072（引擎不截断，直接 400）。两道防线失守：estTokens 按 1/4 字符估算 base64 低算约 3 倍；fitToContext 只裁 12 条以前的旧消息，短对话里的大图从未被裁。修复（server.mjs + public/app.js，已重启生效）：① web_image 大 base64 图存盘 gen/ 改短 /gen/ 链接（同 gen_image 模式）；② estTokens 长 base64 按约 1 token/字符计数；③ fitToContext 兜底：仍超限时最近工具结果也裁到 2000 字符；④ 前端失败时把报错文字写入消息。验证：原始数据（7 条消息、222,515 字符）回放 6.8s 返回完整 1292 字答案。已记录 devlog #26（devlog.html / dev-record-full.html / dev-log.md 同步）、主贴 s_7kea1fl6qbah。

**2026-12-21 追加（HTML 预览截图，devlog #35）**：用户反馈移动端 iframe 自动撑高（#34）后生成页尾部留大片空白、观感差 → 回退：删除高度桥与 matchMedia 撑高逻辑，聊天内预览恢复固定 420px 内滚动；导出模式同域撑高保留（光栅需要）。「新标签打开」改开服务器视图页 `/view.html?id=&p=`（p=write 工具 file_path）：页面内同源 iframe 自动撑到全页高度，顶栏「保存为长图」按钮同步开空白标签→fetch `/shot.png`→blob 替换；`/raw.html` 只吐裸页面并注入 `__EXPORT_READY__` 握手，`/shot.png` 复用 exportCapture（420px 宽、分块拼接）出长图。坑：`j.session && Array.isArray(...)` 返回 true 而非数组，导致消息列表迭代失败、路由 404，已改显式 `inner.messages` 判定。SW v22。验证：w_mxwp00xd32m4d5 的 contracts-compare 页出图 1093x16384 完整无空白尾。

**2026-12-21 追加（视图页 script 截断修复，devlog #35 补丁）**：/view.html 内嵌页面 JSON 含裸 `</script>` 会提前截断视图页自身 script，页面把脚本源码当正文显示；修复：JSON 内所有 `<` 转义为 `\\u003c`，且注释里也不得出现该序列（HTML 解析不认 JS 注释）。验证：view.html 恰一个 script 开/闭标签、script 体 node --check 通过、iframe 撑高 2708px。

**2026-12-21 追加（聊天气泡排版，devlog #36）**：用户认可的文档式排版应用到网页版助手气泡：全视口去助手卡片边框（透明背景、无边框/阴影，用户气泡保留卡片）；连续多图合并为横排图片行 .imgrow（每图上限 200px，放不下自动换行；单图保持独立）；段落/列表/标题间距放宽（p 14px、li 8px、标题 20/10px 且略大于正文加粗）。分组逻辑在 app.js md() 末尾：≥2 连续纯图片行合并进 div.imgrow。验证：node 跑 md() 确认分组与加粗/ol/ul 不受影响；静态预览页（同源 app.css+host.css+真实 md 输出）桌面 1280 与移动 390 视觉审计 0 问题；曾发现 3 图 220px 上限超内容宽 8px 换行，改 200px 修复。提交 c7bdca8，SW v23。

**2026-12-21 追加（参考来源块超链接化，devlog #37）**：移动端回答底端 reference 链接字号放小并以超链接呈现、不露网址：md() 识别「参考来源/参考资料/参考文献/引用来源/来源/References/Sources」等结尾标题行，开启 .refs 紧凑列表（13px 小字、虚线分隔、灰色小标题）；每行锚文本取 URL 前的站点/标题（markdown 链接取链接文字，纯 URL 行回退主机名），裸 URL 只存 href 不显示；无 URL 的 bullet 渲染为小字纯文本；块后普通段落自动闭合 .refs。链接 inline-block 4px 纵向 padding 保住 29px 点击区。坑：顶层 const 在 stub-DOM 脚本早期中断时处于 TDZ，refHeadTest 改为函数声明（提升）规避。验证：node md() 四类参考行+后续段落吞入边界全过；1280 与 390 视觉审计 0 问题（imgrow 三图横排不受影响）。提交 6d8b735，SW v24。

**2026-12-21 追加（文档风格数据卡片+点线链接，devlog #38）**：用户给出桌面端参考截图，要求网页版照此风格。实现：① 引用块（> 连续行）渲染为圆角数据卡片 .doc-card——标题行、纯数字行→34px 绿色大数字 .stat-num、数字后首行→灰色说明 .doc-card__caption、「来源：X」行→药丸徽章 .src-chip；② 正文/参考链接改为正文同色 + 点线下划线（host.css 的 .st-msg--assistant .st-bubble a 规则优先级更高，app.css 用同选择器靠加载顺序取胜，并覆盖 font-weight）；③ server.mjs 新增 FORMAT_HINT 系统提示教模型卡片语法（每答至多 1-2 卡），已重启服务器生效。坑：md() 逐行匹配的是转义后文本，blockquote 正则须用 &gt;。验证：node md() 卡片/徽章/说明/参考块全过；1280 与 390 视觉审计仅正文内联链接小点击区 LOW。提交 b8e86e9，SW v25。

**2026-12-22 追加（条目 39–45：暗色代码块、fence 整页预览、查看器打通、排版）**：① b5b1982（SW v26）工具结果链接点线化+a11y；② 545c0c6 连续纯行包真实 `<p>`；③ 340bd50 代码块明暗双主题保持暗色；④ a3d17d6（SW v30）```html 整文档 fence 渲染为内联预览卡（pushHtmlDoc + srcdoc iframe，与 write 工具预览同源）；⑤ f41df6b（SW v31）fence 卡「新标签打开」改 document.write 修空白页；⑥ 779bd51 fence 文档打通查看器：`/view.html?id=&m=`（m=fence 消息 id），顶栏「保存为长图」，服务端新增 findHtmlFenceContent；坑：host 消息 content 可能非字符串，必须 `typeof m.content === 'string'` 判定；⑦ 01f3d85（SW v32）ChatGPT 式回答排版。现状：工作区干净 @01f3d85，服务 18000 在跑，冒烟全绿（view p/m、raw、shot.png、会话渲染）。引擎环境：0.1.84 稳（0.1.89 有 PLE 崩溃 lineage，control 0.1.90 未发布）；`--vram-reserve-mib 1088` 生效；**改配置 json 必须整体重启 strata-desktop 才生效**；回合中途杀 strata-desktop 会切断当轮回复。非 webui 已知问题：60K+ 长对话重复循环（模型侧退化，长对话建议开新会话）；shot.png 约 7 秒。关键 id：陈良宇 `w_mxygkxvop574wy`、约基奇 `w_mxxzk92lwii7mz`、排行 `w_mxwp00xd32m4d5`；engine api_key `695e82b02afc7e3fec283716572200590a9f755ff699a5c27e6e113b58709c0d`；host API `http://127.0.0.1:47831/api/chats[/<id>]` 带 header `x-strata-client: strata-webui`，消息在 `session.messages`。
