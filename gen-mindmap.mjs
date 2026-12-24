// Generates mindmap.en.svg + mindmap.zh.svg: horizontal mind maps of the
// llm-webui architecture & development history, one per language.
// Pure string layout, no deps. Run: node gen-mindmap.mjs
import fs from 'node:fs';

const B = [
  { t: { en: "Goals", zh: "目标与起点" }, c: "#d97757", items: {
    en: [
      "Local LLM on phone & tablet",
      "Shared chat store + SSE sync with desktop",
      "Zero-dep Node proxy · HTTP 18000 / HTTPS 18443",
      "Self-signed TLS + QR onboarding",
    ],
    zh: [
      "手机/平板访问本地大模型",
      "与桌面共享聊天库 + SSE 实时同步",
      "零依赖 Node 代理 · 18000/18443 双端口",
      "HTTPS 自签证书 + 扫码即开",
    ],
  } },
  { t: { en: "Server", zh: "服务端" }, c: "#7c6bd9", items: {
    en: [
      "SSE streaming chat + server-side agent tool loop",
      "Tool budget (12 calls) & final-answer fallback chain",
      "fitToContext 3-tier compression guard",
      "Keyless parallel search + API providers (Exa/Tavily/…)",
      "Cross-conversation memory — remember / recall tools",
      "Language guard — pure-Chinese output",
      "Modular split into lib/ — 9 modules (12-24)",
    ],
    zh: [
      "SSE 流式对话 + 服务端 agent 工具循环",
      "工具预算 12 次 + 收尾兜底链",
      "fitToContext 三级上下文压缩守卫",
      "无密钥并行搜索 + API 提供商（Exa/Tavily 等）",
      "跨对话长期记忆 · remember / recall 工具",
      "LANGUAGE_HINT 纯中文输出守卫",
      "lib/ 模块化拆分 9 模块（12-24）",
    ],
  } },
  { t: { en: "Media", zh: "媒体" }, c: "#c46a9e", items: {
    en: [
      "Douyin link cards — free, no API key",
      "Referer-proof video proxy (vidproxy)",
      "GPU ASR worker · fp16 / CPU int8 fallback",
      "12s clip transcription: 26s → ~1s warm",
      "Image search + local generation (ComfyUI)",
    ],
    zh: [
      "抖音链接卡片解析 · 免费无 key",
      "vidproxy 防盗链视频代理",
      "GPU 转写 worker · fp16 / CPU int8 回退",
      "12s 视频转写：26s → ~1s（热态）",
      "图片搜索 + ComfyUI 本地生图",
    ],
  } },
  { t: { en: "Frontend", zh: "前端" }, c: "#2f9e6e", items: {
    en: [
      "Desktop-aligned chat UI (vanilla JS, no build)",
      "GFM rendering + poison-sample regression suite",
      "Virtualized long conversations",
      "Local STT fallback when Web Speech fails (Android)",
      "Export any answer to long image / PDF",
    ],
    zh: [
      "聊天 UI 对齐桌面版（原生 JS 无构建）",
      "GFM 渲染 + 毒样本回归测试",
      "大会话虚拟化渲染",
      "Web Speech 失败回退本机识别（安卓）",
      "任意回答导出长图 / PDF",
    ],
  } },
  { t: { en: "Mobile & PWA", zh: "移动与 PWA" }, c: "#3b82c4", items: {
    en: [
      "PWA offline shell + install button",
      "Separate phone & tablet layouts",
      "Self-signed CA install + dual QR codes",
      "Off-LAN access via Tailscale",
    ],
    zh: [
      "PWA 离线壳 + 安装按钮",
      "手机/平板双端布局适配",
      "自签 CA 下载安装 + 双二维码",
      "Tailscale 外网访问",
    ],
  } },
  { t: { en: "Ops", zh: "工程保障" }, c: "#5b6472", items: {
    en: [
      "Watchdog auto-restart, engine-aware",
      "/api/health endpoint + fail-rate stats",
      "smoke.mjs endpoint smoke test (6 checks)",
      "Test matrix: fit / replay / render / search",
      "Bilingual LICENSE + CHANGELOG + WHATSNEW",
    ],
    zh: [
      "watchdog 保活自动重启（引擎感知）",
      "/api/health 健康接口 + 失败率统计",
      "smoke.mjs 接口冒烟测试（6 项检查）",
      "测试矩阵：fit / replay / render / search",
      "双语 LICENSE + CHANGELOG + WHATSNEW",
    ],
  } },
];

const ROOT_W = 250, BRANCH_W = 210, LEAF_W = 640;
const ROOT_X = 40, BRANCH_X = 370, LEAF_X = 660;
const LEAF_H = 36, GROUP_GAP = 30, PAD = 60;
const WIDTH = LEAF_X + LEAF_W + 60;

const SUBTITLE = { en: "Architecture", zh: "架构与历程" };

function build(lang) {
  // vertical layout: each group = leaves stacked with gap; branch box centered
  let groups = [], y = PAD;
  for (const br of B) {
    const h = br.items[lang].length * LEAF_H;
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
    g.br.items[lang].forEach((it, i) => {
      const lcy = g.top + i * LEAF_H + LEAF_H / 2;
      out.push(`<path d="M ${BRANCH_X + BRANCH_W} ${bcy} C ${(BRANCH_X + BRANCH_W + LEAF_X) / 2} ${bcy}, ${(BRANCH_X + BRANCH_W + LEAF_X) / 2} ${lcy}, ${LEAF_X} ${lcy}" fill="none" stroke="${g.br.c}" stroke-width="1.4" opacity="0.4"/>`);
    });
  }
  // root box
  out.push(`<rect x="${ROOT_X}" y="${rootCY - 44}" width="${ROOT_W}" height="88" rx="18" fill="#1c2430"/>`);
  out.push(`<text x="${ROOT_X + ROOT_W / 2}" y="${rootCY - 8}" fill="#fff" font-size="21" font-weight="700" text-anchor="middle">llm-webui</text>`);
  out.push(`<text x="${ROOT_X + ROOT_W / 2}" y="${rootCY + 22}" fill="#cfd6e0" font-size="15" text-anchor="middle">${SUBTITLE[lang]}</text>`);

  for (const g of groups) {
    const { br } = g;
    const bcy = g.top + g.h / 2;
    // branch box
    out.push(`<rect x="${BRANCH_X}" y="${bcy - 22}" width="${BRANCH_W}" height="44" rx="12" fill="${br.c}"/>`);
    out.push(`<text x="${BRANCH_X + BRANCH_W / 2}" y="${bcy + 5}" fill="#fff" font-size="15" font-weight="700" text-anchor="middle">${esc(br.t[lang])}</text>`);
    // leaves
    br.items[lang].forEach((it, i) => {
      const lcy = g.top + i * LEAF_H + LEAF_H / 2;
      out.push(`<rect x="${LEAF_X}" y="${lcy - 15}" width="${LEAF_W}" height="30" rx="8" fill="#ffffff" stroke="${br.c}" stroke-opacity="0.45"/>`);
      out.push(`<rect x="${LEAF_X}" y="${lcy - 15}" width="4" height="30" rx="2" fill="${br.c}"/>`);
      out.push(`<text x="${LEAF_X + 14}" y="${lcy + 4.5}" fill="#2a313c" font-size="13">${esc(it)}</text>`);
    });
  }
  out.push(`</svg>`);
  const dest = new URL(`./mindmap.${lang}.svg`, import.meta.url);
  fs.writeFileSync(dest, out.join('\n'), 'utf8');
  console.log(`mindmap.${lang}.svg written`, WIDTH, 'x', TOTAL);
}

build('en');
build('zh');