// Generates public/roadmap.svg as ONE merged image:
//   part 1 = mindmap.svg (development-history mind map, nested verbatim)
//   part 2 = timeline & schedule section (light theme, same palette)
// Run: node gen-merged.mjs   (regenerate mindmap.svg first via gen-mindmap.mjs)
import fs from 'node:fs';

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---- part 1: nest the existing mind map ----
const mind = fs.readFileSync(new URL('./public/mindmap.svg', import.meta.url), 'utf8');
const mTag = mind.match(/<svg[^>]*>/)[0];
const MW = +mTag.match(/width="(\d+)"/)[1];
const MH = +mTag.match(/height="(\d+)"/)[1];
const mindInner = mind.slice(mTag.length, mind.lastIndexOf('</svg>'));

// ---- part 2: timeline data (same facts as HANDOFF.md §5) ----
const MILES = [
  { d: "2026-12-15", t: "立项与基础", c: "#d97757", items: [
    "零依赖 Node 代理 server.mjs：HTTP 18000 / HTTPS 18443（自签证书）",
    "与桌面版 Strata 共享聊天存储（~/.strata/data/chats），SSE 实时同步",
    "watchdog.ps1 自动重启；手机/平板/桌面三档响应式布局",
  ] },
  { d: "2026-12-16", t: "搜索与语言质量", c: "#7c6bd9", items: [
    "无密钥并行检索改造（Promise.allSettled + 垃圾结果过滤）",
    "多提供商 exa / tavily / brave，当前用 exa（来源质量最优）",
    "纯中文输出修复（语言漂移）；上下文预算计量 + 三级压缩",
  ] },
  { d: "2026-12-18", t: "性能与渲染可靠性", c: "#2f9e6e", items: [
    "大会话虚拟化：8.8MB / 108 条实测，40 条批次 + 「加载更早」",
    "渲染层加固 + 毒样本回归测试 test-render 28/28 全过",
    "修复：工具结果缺 title 导致移动端整条渲染中断（SW v9）",
  ] },
  { d: "2026-12-18", t: "PWA 与多端真机", c: "#3b82c4", items: [
    "可安装 PWA + 离线壳（SW 网络优先），UA 感知 manifest 横竖屏",
    "华为平板真机复测：录音→/api/stt 回退、侧栏收起、全屏回退",
    "Tailscale 外网访问；聊天图片点按放大 lightbox",
  ] },
];
const DEFERRED = [
  "④ 会话管理：重命名 / 删除 / 搜索（用户明确推迟，未动代码）",
  "⑤ webui 鉴权 token（当前仅靠局域网 / Tailscale 隔离）",
];
const CANDS = [
  "exa + tavily 并行取并集检索（最大覆盖与冗余，需改代码）",
  "多模型切换 UI（后端目前固定单引擎）",
  "PWA 双源方案：Tailscale IP vs MagicDNS（待拍板）",
];

// ---- part 2 layout (light theme, aligns with mindmap width) ----
const W = MW;                 // 1360, align left edges
const X = 64, CX = 95, CARD_W = W - CX - 60;
const out = [];
let y = 0;
const HEAD = 56;              // section header block height
y += HEAD;
const topY = y;
const lineY0 = y;
for (const ms of MILES) {
  const cardH = 34 + ms.items.length * 26 + 14;
  ms._y = y; ms._h = cardH;
  y += cardH + 34;
}
y += 10;
const defY = y; y += 34 + DEFERRED.length * 30 + 16;
const candY = y; y += 34 + CANDS.length * 28 + 10;
const footY = y + 26;
const P2_H = footY + 24;
const TOTAL = MH + 48 + P2_H;

out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${TOTAL}" viewBox="0 0 ${W} ${TOTAL}" font-family="'Microsoft YaHei','PingFang SC',sans-serif">`);
out.push(`<rect width="${W}" height="${TOTAL}" fill="#f6f7f9"/>`);

// part 1 inlined as a group (nested <svg> renders inconsistently in some viewers)
out.push(`<g>${mindInner}</g>`);

// divider
out.push(`<line x1="${X}" y1="${MH + 24}" x2="${W - 60}" y2="${MH + 24}" stroke="#d0d7de" stroke-width="2"/>`);

// part 2: timeline axis
out.push(`<line x1="${X}" y1="${MH + 48 + lineY0}" x2="${X}" y2="${MH + 48 + defY + 34 + DEFERRED.length * 30}" stroke="#c3cad4" stroke-width="2"/>`);

// section header: done
let hy = MH + 48 + topY - 34;
out.push(`<text x="${CX}" y="${hy}" font-size="17" font-weight="700" fill="#2f9e6e">时间表：已完成（4 个里程碑，2026-12-15 → 12-18）</text>`);
for (const ms of MILES) {
  const py = MH + 48 + ms._y;
  out.push(`<circle cx="${X}" cy="${py + 10}" r="6" fill="${ms.c}"/>`);
  out.push(`<text x="${CX}" y="${py + 15}" font-size="14" font-weight="700" fill="${ms.c}">${ms.d} · ${esc(ms.t)}</text>`);
  out.push(`<rect x="${CX}" y="${py + 24}" width="${CARD_W}" height="${ms._h - 24}" rx="10" fill="#ffffff" stroke="${ms.c}" stroke-opacity="0.45"/>`);
  out.push(`<rect x="${CX}" y="${py + 24}" width="4" height="${ms._h - 24}" rx="2" fill="${ms.c}"/>`);
  ms.items.forEach((it, i) => {
    out.push(`<text x="${CX + 18}" y="${py + 46 + i * 26}" font-size="13" fill="#2a313c">${esc(it)}</text>`);
  });
}

// deferred
hy = MH + 48 + defY;
out.push(`<text x="${CX}" y="${hy}" font-size="16" font-weight="700" fill="#b98a2f">已推迟（用户明确决定，未动代码）</text>`);
DEFERRED.forEach((it, i) => {
  const ly = MH + 48 + defY + 30 + i * 30;
  out.push(`<circle cx="${X}" cy="${ly - 4}" r="5" fill="#b98a2f"/>`);
  out.push(`<text x="${CX}" y="${ly}" font-size="13" fill="#2a313c">${esc(it)}</text>`);
});

// candidates
hy = MH + 48 + candY;
out.push(`<text x="${CX}" y="${hy}" font-size="16" font-weight="700" fill="#3b82c4">增强候选（无固定时间表）</text>`);
CANDS.forEach((it, i) => {
  out.push(`<text x="${CX}" y="${hy + 28 + i * 28}" font-size="13" fill="#2a313c">· ${esc(it)}</text>`);
});

// footer
out.push(`<text x="40" y="${MH + 48 + footY}" font-size="12" fill="#6b7280">由 HANDOFF.md（2026-12-18）整理 · 合并「开发历程脑图」与「路线图时间表」· 如有出入以 HANDOFF.md 为准</text>`);
out.push(`</svg>`);

fs.writeFileSync(new URL('./public/roadmap.svg', import.meta.url), out.join('\n'), 'utf8');
console.log('merged roadmap.svg written', W, 'x', TOTAL);