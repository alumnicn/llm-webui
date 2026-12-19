// Create a fresh session seeded with the project handoff, via the Strata host import API.
const HOST = 'http://127.0.0.1:47831';
const NEW_ID = 's_llmwebuiarch';
const at = new Date().toISOString();
const handoff = `这个会话由旧会话（s_9eb6i6szcwjz）存档导入，继续 llm-webui 项目。

项目：手机可访问的 Strata 桌面大模型 Web UI，与桌面端共享 ~/.strata/data/chats 聊天库，SSE 同步。已实现：图片上传、本地语音识别（faster-whisper 替代连不上的浏览器云识别）、工具调用（web_search/web_fetch，服务端 agent 循环）、HTTPS 18443、双二维码、桌面同款 UI。

关键环境事实：
- 启动：工作目录 C:\\Users\\alumn\\Documents\\Strata\\Workspace\\llm-webui，命令 F:\\Strata\\node\\node.exe server.mjs（后台）。node 不在 PATH。
- 引擎 http://127.0.0.1:18500，模型 qwen4-35b-a3b-ud-q4_k_xl，上下文 131072，从不截断（超了直接 400）。api_key 在 ~/.strata/data/native-instances/*.json。
- 图片按 vision token 计费（888KB JPEG ≈ 305 token），不是溢出元凶。
- Strata 主机 http://127.0.0.1:47831；POST /api/chats/import 可导入会话（需 x-strata-client 头）。
- 沙箱下 spawn python 用 fd stdio，管道会 EPERM；python stdout 需 reconfigure utf-8。

已完成并验证的修复：
1. 语音：Web Speech API 失败回退 MediaRecorder + POST /api/stt。
2. 搜索中断：工具轮上限 10 + forceFinal 轮 tool_choice:'none' 强制成文。
3. 搜索质量：weakResults 半数 token 命中才跳过 Bing 兜底。
4. 上下文 400：server.mjs 的 fitToContext() 三级压缩（旧工具结果 1200 字/旧正文 2000 字上限、丢最旧工具组、再超 500/700 字；保留最近 12 条；预算 90K）。
5. UI 美化与发送反馈。

全量细节见 C:\\Users\\alumn\\Documents\\Strata\\Workspace\\llm-webui\\HANDOFF.md；存档 zip 在 llm-webui-backups\\llm-webui-project-2026-12-15.zip（不含 models/，首跑自动下载）。验证：node test-fit.mjs / test-fit2.mjs。`;

const session = {
  id: NEW_ID,
  title: 'llm-webui 项目交接（存档导入）',
  messages: [
    { id: 'm_import01', role: 'user', content: handoff, at },
    {
      id: 'm_import02', role: 'assistant',
      content: '已接收存档。llm-webui 项目全部上下文已导入：项目架构、启动方式、引擎/主机端口与密钥位置、五个已验证修复（语音本地识别、工具轮上限与强制成文、搜索兜底、上下文压缩守卫、UI 美化）以及验证脚本都在。后续在这个会话里继续即可，全量细节见 HANDOFF.md。',
      at,
    },
  ],
};

const r = await fetch(`${HOST}/api/chats/import`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-strata-client': 'llm-webui-archive' },
  body: JSON.stringify({ sessions: [session] }),
});
console.log('import status', r.status, await r.text());

const l = await fetch(`${HOST}/api/chats`, { headers: { 'x-strata-client': 'llm-webui-archive' } });
const j = await l.json();
const mine = (j.chats || []).find(c => c.id === NEW_ID);
console.log('listed:', JSON.stringify(mine));