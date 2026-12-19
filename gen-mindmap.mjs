// Generates mindmap.svg: horizontal mind map of the llm-webui development
// history. Pure string layout, no deps. Run: node gen-mindmap.mjs
import fs from 'node:fs';

const B = [
  { t: "起点与目标", c: "#d97757", items: [
    "手机/平板访问 Strata 桌面大模型（12-15 起步）",
    "与桌面端共享 ~/.strata 聊天状态库，SSE 同步",
    "零依赖 Node 代理 server.mjs，18000/18443 双端口",
    "HTTPS 自签证书：麦克风权限要求安全上下文",
  ] },
  { t: "服务端能力", c: "#7c6bd9", items: [
    "/api/chat SSE 流式 + 服务端 agent 工具循环",
    "工具预算 12 次、forceFinal 收尾链、XML 泄漏判定",
    "fitToContext 三级压缩防 131K 上下文超限",
    "搜索改造：DDG+Bing → 维基并行 + 相关性打分",
    "无密钥 → API 搜索 exa/tavily 多提供商可切换",
    "LANGUAGE_HINT 纯中文输出、修语言漂移",
    "/api/stt 本地语音：faster-whisper small CPU int8",
  ] },
  { t: "前端与体验", c: "#2f9e6e", items: [
    "composer 对齐桌面版、按压反馈、空输入禁发",
    "md() 渲染加固 + 26 个毒样本回归测试",
    "大会话虚拟化：40 条批次 + 加载更早 + 滚动锚定",
    "会话抽屉易用性：关闭按钮 / 删除确认 / 点外兜底",
  ] },
  { t: "移动端与 PWA", c: "#3b82c4", items: [
    "手机抽屉 + 粘性顶栏 + 五图标顶栏（390 实测）",
    "PWA：manifest + sw 网络优先离线壳 + 安装按钮",
    "零依赖图标生成 make-icons.mjs",
    "自签 CA /server.crt 下载安装 + 双二维码",
    "Tailscale 外网 + 证书 SAN 自愈 + 防火墙修复",
  ] },
  { t: "平板第一轮", c: "#c46a9e", items: [
    "Kimi/Edge 图标不可见 → xlink:href 兼容",
    "index/app.js GBK 乱码全量修复",
    "横屏侧栏被压 64px → 覆盖回 268px",
    "排版密度：行高 1.7、composer 净空 132px",
  ] },
  { t: "平板第二轮（真机）", c: "#b98a2f", items: [
    "语音：任何厂商错误码都回退本机识别",
    "manifest 按 UA 下发：平板自由旋转 / 手机锁竖屏",
    "左栏可收起 + 显眼收起按钮",
    "pwaChromeFallback：全屏收回华为外壳浏览器条",
    "SW 版本 v7 与 bump 约定",
  ] },
  { t: "工程保障", c: "#5b6472", items: [
    "watchdog 自动拉起 / 崩溃重启 / 离线停服",
    "测试脚本矩阵：fit / replay / render / search",
    "HANDOFF.md 交接文档随修复同步",
    "路线图 ④ 会话管理 ⑤ 鉴权 token 明确推迟",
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
out.push(`<text x="${ROOT_X + ROOT_W / 2}" y="${rootCY + 22}" fill="#cfd6e0" font-size="15" text-anchor="middle">Web 开发历程</text>`);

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