// Generates mindmap.svg: horizontal bilingual (EN+中文) mind map of the
// llm-webui architecture & development history. Pure string layout, no deps.
// Run: node gen-mindmap.mjs
import fs from 'node:fs';

const B = [
  { t: "目标与起点 Goals", c: "#d97757", items: [
    "手机/平板访问本地大模型 Local LLM on phone & tablet",
    "与桌面共享聊天库 Shared chat store + SSE sync",
    "零依赖 Node 代理 Zero-dep Node proxy · 18000/18443",
    "HTTPS 自签+扫码 Self-signed TLS + QR onboarding",
  ] },
  { t: "服务端 Server", c: "#7c6bd9", items: [
    "SSE 流式 + agent 工具循环 SSE chat + server tool loop",
    "工具预算 12 次、forceFinal 收尾 Tool budget & fallback chain",
    "fitToContext 三级压缩 3-tier context compression guard",
    "无密钥搜索+多提供商 Keyless search + API providers",
    "LANGUAGE_HINT 纯中文 Pure-Chinese output guard",
    "lib/ 模块化拆分 8 模块 Modular split into lib/ (12-24)",
  ] },
  { t: "媒体 Media", c: "#c46a9e", items: [
    "抖音卡片解析 Douyin link cards · free, no API key",
    "vidproxy 防防盗链代理 Referer-proof video proxy",
    "GPU 转写 worker GPU ASR worker · fp16 / CPU int8",
    "12s 视频 26s→1s 转写 12s clip: 26s → ~1s warm",
    "图片搜索+ComfyUI 生图 Image search + local gen",
  ] },
  { t: "前端 Frontend", c: "#2f9e6e", items: [
    "聊天 UI 对齐桌面 Desktop-aligned chat UI",
    "GFM 渲染+毒样本回归 GFM render + regression suite",
    "大会话虚拟化 Virtualized long conversations",
    "语音回退本机识别 Local STT fallback (Android)",
    "回答导出长图/PDF Export answers to image / PDF",
  ] },
  { t: "移动与 PWA Mobile & PWA", c: "#3b82c4", items: [
    "PWA 离线壳+安装 Offline shell + install button",
    "手机/平板双适配 Phone + tablet layouts",
    "自签 CA 安装+双二维码 CA install + dual QR",
    "Tailscale 外网访问 Off-LAN access via Tailscale",
  ] },
  { t: "工程保障 Ops", c: "#5b6472", items: [
    "watchdog 保活/引擎感知 Watchdog auto-restart, engine-aware",
    "/api/health 健康+失败率 Health endpoint + fail-rate stats",
    "smoke.mjs 冒烟测试 Endpoint smoke test (6 checks)",
    "测试矩阵 fit/replay/render/search Test script matrix",
    "双语 LICENSE+CHANGELOG Bilingual license & changelog",
  ] },
];

const ROOT_W = 250, BRANCH_W = 210, LEAF_W = 640;
const ROOT_X = 40, BRANCH_X = 370, LEAF_X = 660;
const LEAF_H = 36, GROUP_GAP = 30, PAD = 60;
const WIDTH = LEAF_X + LEAF_W + 60;

// vertical layout: each group = leaves stacked with gap; branch box centered
let groups = [], y = PAD;
for (const br of B) {
  const h = br.items.length * LEAF_H;
  groups.push({ br, top: y, h });
  y += h + GROUP_GAP;
}
const TOTAL = y - GROUP_GAP + PAD;

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
let out = [];
out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${TOTAL}" viewBox="0 0 ${WIDTH} ${TOTAL}" font-family="'Microsoft YaHei','PingFang SC',sans-serif">`);
out.push(`<rect width="${WIDTH}" height="${TOTAL}" fill="#f6f7f9"/>`);

const rootCY = TOTAL / 2;
// links first (under boxes)
for (const g of groups) {
  const bcy = g.top + g.h / 2;
  out.push(`<path d="M ${ROOT_X + ROOT_W} ${rootCY} C ${(ROOT_X + ROOT_W + BRANCH_X) / 2} ${rootCY}, ${(ROOT_X + ROOT_W + BRANCH_X) / 2} ${bcy}, ${BRANCH_X} ${bcy}" fill="none" stroke="${g.br.c}" stroke-width="2.5" opacity="0.55"/>`);
  g.br.items.forEach((it, i) => {
    const lcy = g.top + i * LEAF_H + LEAF_H / 2;
    out.push(`<path d="M ${BRANCH_X + BRANCH_W} ${bcy} C ${(BRANCH_X + BRANCH_W + LEAF_X) / 2} ${bcy}, ${(BRANCH_X + BRANCH_W + LEAF_X) / 2} ${lcy}, ${LEAF_X} ${lcy}" fill="none" stroke="${g.br.c}" stroke-width="1.4" opacity="0.4"/>`);
  });
}
// root box
out.push(`<rect x="${ROOT_X}" y="${rootCY - 44}" width="${ROOT_W}" height="88" rx="18" fill="#1c2430"/>`);
out.push(`<text x="${ROOT_X + ROOT_W / 2}" y="${rootCY - 8}" fill="#fff" font-size="21" font-weight="700" text-anchor="middle">llm-webui</text>`);
out.push(`<text x="${ROOT_X + ROOT_W / 2}" y="${rootCY + 22}" fill="#cfd6e0" font-size="15" text-anchor="middle">架构与历程 Architecture</text>`);

for (const g of groups) {
  const { br } = g;
  const bcy = g.top + g.h / 2;
  // branch box
  out.push(`<rect x="${BRANCH_X}" y="${bcy - 22}" width="${BRANCH_W}" height="44" rx="12" fill="${br.c}"/>`);
  out.push(`<text x="${BRANCH_X + BRANCH_W / 2}" y="${bcy + 5}" fill="#fff" font-size="15" font-weight="700" text-anchor="middle">${esc(br.t)}</text>`);
  // leaves
  br.items.forEach((it, i) => {
    const lcy = g.top + i * LEAF_H + LEAF_H / 2;
    out.push(`<rect x="${LEAF_X}" y="${lcy - 15}" width="${LEAF_W}" height="30" rx="8" fill="#ffffff" stroke="${br.c}" stroke-opacity="0.45"/>`);
    out.push(`<rect x="${LEAF_X}" y="${lcy - 15}" width="4" height="30" rx="2" fill="${br.c}"/>`);
    out.push(`<text x="${LEAF_X + 14}" y="${lcy + 4.5}" fill="#2a313c" font-size="13">${esc(it)}</text>`);
  });
}
out.push(`</svg>`);
fs.writeFileSync(new URL('./mindmap.svg', import.meta.url), out.join('\n'), 'utf8');
console.log('mindmap.svg written', WIDTH, 'x', TOTAL);