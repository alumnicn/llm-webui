// Strata Chat frontend — vanilla JS, no dependencies. Uses the Strata UI kit classes.
"use strict";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, html) => { const n = document.createElement(tag); if (cls) n.className = cls; if (html != null) n.innerHTML = html; return n; };
const mobile = () => window.matchMedia("(max-width:899px)").matches;

// ---------------- state ----------------
const store = {
  load() { try { return JSON.parse(localStorage.getItem("strata-chat") || "{}"); } catch { return {}; } },
  save(s) { localStorage.setItem("strata-chat", JSON.stringify(s)); },
};
let data = store.load();           // { theme, lastModel, settings } — conversations live in the shared store
if (!data.settings) data.settings = { temperature: 0.7, maxTokens: 0, system: "" };
// Shared chat store: the same JSON files the desktop app uses (~/.strata/data/chats),
// reached through this server's /api/chats proxy. `session` is the open chat object.
let chatList = [];                 // [{ id, rev, title, updatedAt, ... }]
let session = null;                // open chat (desktop session shape) or null for a new unsaved chat
let curId = null;
let curRev = 0;
let backends = [];
let attachments = [];
let aborter = null;
let sending = false;
let serverMeta = { ips: [], port: location.port || 80, tlsPort: 0 };

// Export mode: the server's headless Chrome loads ?export=<chatId> and
// rasterizes just that conversation as a long image / PDF (exportCapture in
// server.mjs). Light theme, no app chrome, every message expanded; the page
// sets window.__EXPORT_READY__ once it has settled.
const EXPORT_ID = new URLSearchParams(location.search).get("export") || "";
// Optional &msg=<index>: rasterize a single assistant answer instead of the
// whole conversation (per-answer share from the message footer).
const EXPORT_MSG = new URLSearchParams(location.search).get("msg");
if (EXPORT_ID) {
  document.body.classList.add("export-mode");
  data.theme = "light";
}

// ---------------- theme ----------------
function applyTheme() {
  const dark = data.theme === "dark";
  if (dark) document.documentElement.setAttribute("data-theme", "dark");
  else document.documentElement.removeAttribute("data-theme");
  $("icoMoon").hidden = dark;
  $("icoSun").hidden = !dark;
  document.querySelectorAll(".brand-theme-img").forEach(im => {
    im.src = dark ? "host/brand/strata-lockup-dark.svg" : "host/brand/strata-lockup-light.svg";
  });
  const mc = document.querySelector('meta[name="theme-color"]');
  if (mc) mc.content = dark ? "#0e1113" : "#f9fafb";
  store.save(data);
}
$("btnTheme").onclick = () => { data.theme = data.theme === "dark" ? "light" : "dark"; applyTheme(); };

// ---------------- drawers / scrim ----------------
const scrim = $("scrim");
function anyDrawerOpen() {
  return $("convDrawer").dataset.open === "true" || $("settingsDrawer").dataset.open === "true";
}
function syncScrim() {
  if (anyDrawerOpen()) { scrim.hidden = false; requestAnimationFrame(() => scrim.classList.add("show")); }
  else { scrim.classList.remove("show"); setTimeout(() => { if (!anyDrawerOpen()) scrim.hidden = true; }, 200); }
}
function setConvDrawer(open) {
  $("convDrawer").dataset.open = open ? "true" : "false";
  // host.css hides .nav under 767px unless the .app wrapper carries data-nav-open.
  document.querySelector(".app").dataset.navOpen = open ? "true" : "false";
  if (open) $("settingsDrawer").dataset.open = "false";
  syncScrim();
}
function setSettingsDrawer(open) {
  $("settingsDrawer").dataset.open = open ? "true" : "false";
  if (open) $("convDrawer").dataset.open = "false";
  syncScrim();
}
const tabletRange = () => matchMedia("(min-width: 900px) and (max-width: 1279px)").matches;
function setNavCollapsed(closed) {
  document.querySelector(".app").dataset.navClosed = closed ? "true" : "false";
}
$("btnMenu").onclick = () => {
  // Tablets: collapse the in-grid sidebar; phones: slide the drawer.
  if (tabletRange()) { setNavCollapsed(document.querySelector(".app").dataset.navClosed !== "true"); return; }
  setConvDrawer($("convDrawer").dataset.open !== "true");
};
$("btnConvClose").onclick = () => setConvDrawer(false);
$("btnSettings").onclick = () => setSettingsDrawer($("settingsDrawer").dataset.open !== "true");
$("btnMore").onclick = () => setSettingsDrawer(true);
$("btnSettingsClose").onclick = () => setSettingsDrawer(false);
scrim.onclick = () => { setConvDrawer(false); setSettingsDrawer(false); };
// Outside tap, document-level too: some mobile WebViews mis-hit-test the
// fixed scrim and swallow the tap without closing the drawer.
document.addEventListener("click", (e) => {
  if (!anyDrawerOpen()) return;
  if (e.target.closest && e.target.closest("#convDrawer, #settingsDrawer, #btnMenu, #btnSettings, #btnMore")) return;
  setConvDrawer(false); setSettingsDrawer(false);
}, true);
window.addEventListener("resize", () => { if (!mobile()) { setConvDrawer(false); } });

// ---------------- PWA chrome fallback ----------------
// Some shells (e.g. home-screen shortcuts on Huawei tablets) wrap the
// installed page in browser chrome even when it launches app-like. When the
// window looks like an app but the viewport is shorter than the window,
// request fullscreen to reclaim the strip; exiting fullscreen by hand is
// respected for the rest of the session so browsing stays usable.
(function pwaChromeFallback() {
  const appish = matchMedia("(display-mode: standalone)").matches || navigator.standalone
    || (navigator.maxTouchPoints > 0 && innerWidth >= 900);
  if (!appish) return;
  if (sessionStorage.getItem("strata-fs-off") === "1") return;
  const el = document.documentElement;
  const ask = () => {
    if (document.fullscreenElement || !el.requestFullscreen) return;
    if (outerHeight - innerHeight <= 60) return; // no chrome strip to reclaim
    el.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
  };
  addEventListener("load", ask);
  // requestFullscreen usually needs a user gesture on Android WebViews.
  addEventListener("pointerdown", function once() {
    removeEventListener("pointerdown", once);
    ask();
  });
  addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement && outerHeight - innerHeight > 60) {
      sessionStorage.setItem("strata-fs-off", "1");
    }
  });
})();

// ---------------- image lightbox ----------------
const lightbox = $("lightbox");
function openLightbox(src) {
  lightbox.querySelector("img").src = src;
  lightbox.classList.remove("zoom");
  lightbox.hidden = false;
  lightbox.scrollTop = 0; lightbox.scrollLeft = 0;
}
function closeLightbox() {
  lightbox.hidden = true;
  lightbox.querySelector("img").src = "";
}
lightbox.addEventListener("click", (e) => {
  // tap the backdrop closes, tap the image toggles natural size (pan).
  if (e.target === lightbox) closeLightbox();
  else lightbox.classList.toggle("zoom");
});
addEventListener("keydown", (e) => { if (e.key === "Escape" && !lightbox.hidden) closeLightbox(); });
// Delegate: any chat image (markdown mdimg, uploads) opens the lightbox.
document.addEventListener("click", (e) => {
  const img = e.target.closest && e.target.closest(".st-bubble img, .msg-images img");
  if (img && img.src && img.naturalWidth > 0) openLightbox(img.src);
}, true);

// ---------------- conversation list (shared with the desktop app) ----------------
// Client-side filter over the shared list; empty string = show all.
let convQuery = "";

function renderConvList() {
  const list = $("convList"); list.innerHTML = "";
  const q = convQuery.trim().toLowerCase();
  // The conversation being written right now belongs in the list even before
  // the host echoes it back, so a slow first save never hides the open chat.
  const hostList = (session && curId && !chatList.some(r => r.id === curId))
    ? [...chatList, { id: curId, title: session.title, updatedAt: session.updatedAt }]
    : chatList;
  let rows = [...hostList].sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  if (q) rows = rows.filter(r => String(r.title || "").toLowerCase().includes(q));
  if (!rows.length) {
    const empty = el("div", "conv-empty", q ? "没有匹配的对话" : "还没有对话");
    list.append(empty);
    return;
  }
  for (const row of rows) {
    const item = el("div", "conv-item" + (row.id === curId ? " active" : ""));
    const t = el("span", "t"); t.textContent = row.title || "新对话";
    const del = el("button", "del", "✕");
    del.title = "删除";
    del.onclick = async (e) => {
      e.stopPropagation();
      // The row — used to be mistaken for a drawer-close button; confirm so a
      // mis-tap never silently deletes a conversation.
      const label = String(row.title || "新对话").slice(0, 24);
      if (!confirm(`删除对话「${label}」？`)) return;
      // DELETE is rev-checked by the host: send the row's revision, and on a
      // conflict refetch the list once and retry with the fresh revision.
      const del = (rev) => fetch("/api/chats/" + encodeURIComponent(row.id), {
        method: "DELETE", headers: rev ? { "x-strata-base-rev": String(rev) } : {},
      });
      try {
        const dr = await del(row.rev);
        if (dr.status === 409) {
          const j = await (await fetch("/api/chats")).json().catch(() => null);
          const fresh = ((j && j.chats) || []).find(c => c.id === row.id);
          if (fresh) await del(fresh.rev);
        }
      } catch { }
      if (curId === row.id) { session = null; curId = null; renderChat(); updateCtx(); }
      loadChats();
    };
    item.append(t, del);
    item.onclick = async () => { await openChat(row.id); if (mobile()) setConvDrawer(false); };
    list.append(item);
  }
}

async function loadChats() {
  try {
    const r = await fetch("/api/chats");
    const j = await r.json();
    // 回收站里的会话不显示，与桌面端行为一致（2027-01-01：某对话被移入回收站后两端列表不一致）。
    if (Array.isArray(j.chats)) chatList = j.chats.filter(c => !c.trashedAt);
  } catch { /* host offline: keep the last list */ }
  renderConvList();
}

function genId(prefix) {
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// A chat is only written to the store on its first send, like the desktop app.
function newSession() {
  const now = new Date().toISOString();
  session = {
    id: genId("w_"), title: "", defaultTitle: false,
    createdAt: now, updatedAt: now, messages: [],
    workspace: "C:\\Users\\you\\Documents\\Strata\\Workspace",
    tokensIn: 0, tokensOut: 0,
    preferences: { mode: "bypass", thinking: effortOpts().def, thinkingBudget: 0 },
    lastReadAt: now, statsAvailable: true,
  };
  curId = session.id;
  curRev = 0;
  renderConvList();
  renderChat();
  updateCtx();
  return session;
}

// keepScroll=true (live-sync refetch) preserves the reading position when the
// user is not at the bottom, so remote saves don't yank them out of history.
async function openChat(id, keepScroll) {
  const prevGap = keepScroll && session
    ? (() => {
        const inner = innerScrolling();
        const top = inner ? chatScroll.scrollTop : (window.scrollY || document.documentElement.scrollTop || 0);
        const max = inner ? chatScroll.scrollHeight - chatScroll.clientHeight
                          : document.documentElement.scrollHeight - window.innerHeight;
        return max - top;
      })()
    : null;
  try {
    const r = await fetch("/api/chats/" + encodeURIComponent(id));
    if (!r.ok) throw new Error("HTTP " + r.status);
    const j = await r.json();
    session = j.session || j;
    curRev = j.rev || 0;
    curId = session.id || id;
  } catch { session = null; curId = null; }
  renderConvList();
  // Live-sync refetch while reading mid-chat keeps the reading position
  // (renderChat restores it); a fresh open, or a refetch while the user was
  // already at the bottom, pins to the newest message instead. During an
  // active gesture (userNavAt) even a near-bottom refetch keeps the position:
  // a rebuild landing mid-drag would otherwise rubber-band the view back.
  const navFresh = keepScroll && Date.now() - userNavAt < 1500;
  renderChat({ toBottom: !keepScroll || prevGap == null || (!navFresh && prevGap <= 80) });
  updateCtx();
}

// Saves a chat to the shared store; the desktop app sees it live.
// Pass an explicit object so a concurrent openChat() swap can't lose writes.
let saveWarned = false;
async function saveSession(obj) {
  const s = obj || session;
  if (!s) return;
  s.updatedAt = new Date().toISOString();
  try {
    const headers = { "content-type": "application/json" };
    if (curRev) headers["x-strata-base-rev"] = String(curRev);
    const r = await fetch("/api/chats/" + encodeURIComponent(s.id), {
      method: "PUT", headers, body: JSON.stringify(s),
    });
    if (r.ok) {
      const j = await r.json().catch(() => null);
      if (j && j.rev) curRev = j.rev;
      saveWarned = false;
      // The host normally broadcasts the change back; add the row locally too
      // so the list never depends on catching that event.
      if (!chatList.some(x => x.id === s.id)) {
        chatList.push({ id: s.id, title: s.title, updatedAt: s.updatedAt });
        renderConvList();
      }
    } else if (!saveWarned) {
      // Never swallow a failed save silently again (that is how the
      // 玻璃杯 conversation vanished without a trace on 12-30).
      saveWarned = true;
      toast("⚠ 对话保存失败（" + r.status + "），本条只在本地，刷新前别关页面");
    }
  } catch {
    if (!saveWarned) { saveWarned = true; toast("⚠ 连不上服务器，对话暂存本地"); }
  }
}

function startNewChat() {
  session = null; curId = null; curRev = 0;
  renderConvList();
  renderChat();
  updateCtx();
  if (mobile()) setConvDrawer(false);
}
$("btnNew").onclick = startNewChat;
$("btnNewMobile").onclick = startNewChat;

// Conversation search: a plain filled pill bar (icon + placeholder). It never
// auto-focuses, so opening the drawer keeps the keyboard down; tapping the
// bar focuses it. Typing filters the list and reveals a ✕ clear button;
// Escape or ✕ clears the filter so the full list is never silently truncated.
{
  const box = $("convSearch"), clear = $("btnSearchClear");
  const sync = () => { clear.hidden = !box.value; };
  const apply = (v) => { box.value = v; convQuery = v; sync(); renderConvList(); };
  box.addEventListener("input", () => { convQuery = box.value; sync(); renderConvList(); });
  clear.onclick = () => { apply(""); box.focus({ preventScroll: true }); };
  box.addEventListener("keydown", (e) => { if (e.key === "Escape" && box.value) apply(""); });
  sync();
}

// ---------------- backends / models ----------------
function backendOf(v) { const b = backends.find(x => x.models.some(m => m.id === v)); return b ? b.id : "strata"; }
function modelInfo(v) {
  for (const b of backends) { const m = b.models.find(x => x.id === v); if (m) return { backend: b, model: m }; }
  return null;
}

async function loadBackends() {
  try {
    const r = await fetch("/api/backends");
    const j = await r.json();
    backends = j.backends || [];
    if (j.ips) serverMeta = { ips: j.ips, port: j.port || serverMeta.port, tlsPort: j.tlsPort || 0 };
  } catch { backends = []; }
  renderModels();
  renderStatus();
}

// Default model: Strata Desktop first. An old saved choice (e.g. from the
// Ollama-only era) only wins when Strata is offline; a fresh pick of an
// Ollama model is remembered for the session but reloaded as Strata default.
function pickDefaultModel() {
  const sel = $("modelSel");
  if (!sel.options.length) return;
  const strataFirst = (() => {
    for (const b of backends) if (b.id === "strata" && b.models.length) return b.models[0].id;
    return null;
  })();
  const last = data.lastModel;
  const inOpts = !!last && [...sel.options].some(o => o.value === last);
  let val;
  if (inOpts && (!strataFirst || backendOf(last) === "strata")) val = last;
  else if (strataFirst) val = strataFirst;
  else val = sel.options[0].value;
  if (sel.value !== val) sel.value = val;
  data.lastModel = val; store.save(data);
  updateCtx();
  renderChips();
}

function renderModels() {
  const sel = $("modelSel");
  sel.innerHTML = "";
  for (const b of backends) {
    if (!b.models.length) continue;
    const og = document.createElement("optgroup");
    og.label = b.label + (b.online ? "" : "（离线）");
    for (const m of b.models) {
      const o = document.createElement("option");
      o.value = m.id; o.textContent = m.label;
      og.append(o);
    }
    sel.append(og);
  }
  pickDefaultModel();
}

$("modelSel").onchange = () => { data.lastModel = $("modelSel").value; store.save(data); updateCtx(); renderChips(); };

const fmtK = (n) => n == null ? "—" : (n >= 100000 ? Math.round(n / 1000) + "K" : (n / 1000).toFixed(1) + "K");

function updateCtx() {
  const v = $("modelSel").value;
  const info = v ? modelInfo(v) : null;
  const ctx = info && info.model.context ? info.model.context : null;
  let used = 0;
  if (session) {
    for (const m of session.messages) {
      if (m.role === "assistant" && (m.contextUsed || m.inputTokens)) used = m.contextUsed || m.inputTokens || 0;
    }
  }
  $("ctxPill").textContent = ctx ? `${used ? fmtK(used) : "0"} / ${fmtK(ctx)}` : (ctx || "—");
}

function renderStatus() {
  const s = backends.find(b => b.id === "strata");
  const foot = $("backendFoot"); foot.innerHTML = "";
  const badge = el("span", "st-badge" + (s && s.online ? "" : " off"));
  badge.textContent = "Strata Desktop" + (s && s.online ? " · 在线" : " · 离线");
  foot.append(badge);
}
setInterval(loadBackends, 15000);

// ---------------- markdown-lite ----------------
function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function inline(s) {
  s = s.replace(/`([^`\n]+)`/g, '<code class="inline">$1</code>');
  s = s.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
  s = s.replace(/(^|\s)\*([^*\n]+)\*(?=\s|$|[，。！？；：])/g, "$1<i>$2</i>");
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  // auto-link bare URLs (ChatGPT/Grok do this); skip ones already inside href="..." or anchor text
  s = s.replace(/(?:https?:\/\/|www\.)[^\s<>"')\]}，。、；：！？】」』]+/g, (m, off, str) => {
    if (str.lastIndexOf("<a ", off) > str.lastIndexOf("</a>", off)) return m;
    const tr = m.match(/[.,;:!?]+$/);
    const url = tr ? m.slice(0, -tr[0].length) : m;
    const href = url.startsWith("www.") ? "https://" + url : url;
    return `<a href="${href}" target="_blank" rel="noopener">${url}</a>${tr ? tr[0] : ""}`;
  });
  return s;
}
// Trailing "references" heading line (参考来源：/References: etc.), optionally
// with a bullet/number prefix. Function declaration (hoisted) so it stays
// available even if top-level init aborts earlier in the stub environment.
function refHeadTest(line) {
  return /^\s*(?:[-*]\s*|\d+[.)]\s*)?(?:参考来源|参考资料|参考文献|引用来源|资料来源|来源|参考链接|References|Sources)\s*[:：]?\s*$/i.test(line);
}
// Parse one reference line: strip bullet/number, pull the URL out, and use the
// text before the URL (site/title label) as the anchor text so the raw URL
// never appears; URL-only lines fall back to the hostname.
function refParse(line) {
  const s = line.replace(/^\s*(?:[-*]\s*|\d+[.)]\s*)+/, "").trim();
  const mdLink = s.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/);
  const urlM = s.match(/https?:\/\/[^\s<>"')\]}，。、；：！？】」』]+/);
  if (mdLink) {
    return { url: mdLink[2], label: mdLink[1], rest: s.slice(mdLink[0].length).replace(/^[\s:：]+/, "") };
  }
  if (urlM) {
    const pre = s.slice(0, urlM.index).replace(/[\s:：\-–—]+$/, "").trim();
    const host = urlM[0].replace(/^https?:\/\//, "").split("/")[0].replace(/^www\./, "");
    return { url: urlM[0].replace(/[.,;:!?]+$/, ""), label: pre || host, rest: "" };
  }
  return { url: "", label: s, rest: "" };
}
function svgBlock(inner) {
  const s = inner
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, "")
    .replace(/\son[a-z]+\s*=\s*'[^']*'/gi, "")
    .replace(/\s(href|src)\s*=\s*"javascript:[^"]*"/gi, "");
  return `<div class="svgwrap">${s}</div>`;
}
function md(src) {
  // Input hardening: null-safe, and literal NUL bytes become U+FFFD so they
  // can never collide with the \0C0\0 sentinels used to re-inject code/svg/img.
  src = String(src == null ? "" : src).replace(/\u0000/g, "\uFFFD").replace(/\r\n?/g, "\n");
  const codes = [];
  const svgs = [];
  const imgs = [];
  const dys = [];
  const maths = [];
  const NULCH = String.fromCharCode(0);
  const pushImg = (alt, url) => {
    const u = String(url).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    imgs.push(`<img class="mdimg" src="${u}" alt="${String(alt).replace(/"/g, "&quot;")}" loading="lazy" onerror="this.onerror=null;this.src='/imgproxy?url='+encodeURIComponent(this.src)">`);
    return NULCH + "I" + (imgs.length - 1) + NULCH;
  };
  // Pasted Douyin / Xiaohongshu links become inline video cards: dyScan()
  // resolves each URL once through the server's free parser (/api/douyin,
  // /api/xhs) and fills in the <video> (see below).
  const PLATS = {
    douyin: { icon: "🎬", label: "抖音视频", open: "在抖音打开" },
    xhs: { icon: "📕", label: "小红书视频", open: "在小红书打开" },
    sph: { icon: "📹", label: "视频号", open: "在微信打开" },
  };
  const pushDouyin = (url, plat) => {
    const p = PLATS[plat] || PLATS.douyin;
    const u = String(url).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    dys.push(
      `<div class="dy-card" data-dy="${u}" data-plat="${plat === "xhs" || plat === "sph" ? plat : "douyin"}">` +
      `<div class="dy-card__bar"><span class="dy-card__title">${p.icon} ${p.label}</span><span class="dy-card__status">解析中…</span></div>` +
      `<video class="dy-card__video" controls playsinline preload="metadata" referrerpolicy="no-referrer" hidden></video>` +
      `<div class="dy-card__meta" hidden></div>` +
      `<details class="dy-card__tr" hidden><summary>口播文案</summary><div class="dy-card__tr-text"></div></details>` +
      `<div class="dy-card__fail" hidden><span>无法内嵌播放，点右侧链接观看</span><a href="${u}" target="_blank" rel="noopener noreferrer">${p.open} ↗</a></div>` +
      `</div>`);
    return NULCH + "D" + (dys.length - 1) + NULCH;
  };
  // Code content bypasses the later esc(src2) pass (it is substituted back
  // after escaping), so escape it here — otherwise tags like <tool_call in a
  // snippet are parsed as real elements.
  const pushCode = c => { codes.push(`<pre><code>${esc(c.replace(/\n$/, ""))}</code></pre>`); return NULCH + "C" + (codes.length - 1) + NULCH; };
  const pushSvg = s => { svgs.push(svgBlock(s)); return NULCH + "S" + (svgs.length - 1) + NULCH; };
  // A ```html fence holding a full document renders as an inline page preview
  // (same card the write-tool previews use) with a collapsed source view: on a
  // phone a pasted file path is unreachable and a raw code wall is the worst
  // way to deliver a finished page (2026-12-22).
  const pushHtmlDoc = c => {
    const e = esc(c.replace(/\n$/, ""));
    const card = `<div class="html-prev"><div class="html-prev__bar"><span class="html-prev__name muted">页面预览</span>` +
      // With a saved message id the button opens the server viewer (toolbar with
      // "保存为长图", same as write-tool pages); mid-stream, before the answer is
      // saved, fall back to writing the document into a blank tab.
      `<button type="button" class="html-prev__btn" onclick='var n=this.closest(".st-msg");var mid=n&&n.getAttribute("data-mid");if(mid){window.open("/view.html?id="+encodeURIComponent(curId)+"&m="+encodeURIComponent(mid),"_blank");}else{var w=window.open("","_blank");if(w){w.document.open();w.document.write(this.closest(".html-prev").querySelector("iframe").srcdoc);w.document.close();}}'>新标签打开</button></div>` +
      `<iframe class="html-prev__frame" sandbox="allow-scripts allow-popups allow-modals" srcdoc="${e.replace(/"/g, "&quot;")}"></iframe>` +
      `<details class="st-collapse"><summary>查看源代码</summary><div class="st-collapse__body"><pre><code>${e}</code></pre></div></details></div>`;
    codes.push(card);
    return NULCH + "C" + (codes.length - 1) + NULCH;
  };
  // Math is extracted before escaping so KaTeX receives raw TeX. Display:
  // $$...$$ or \[...\]; inline: $...$ with tight (space-free) ends so currency
  // like "$5 and $10" is not mistaken for math. Missing katex falls back to
  // escaped source in <code> (see renderMath).
  const pushMath = (tex, display) => { maths.push({ tex, display }); return NULCH + "M" + (maths.length - 1) + NULCH; };
  // ```svg / ```xml fences with real markup render as images; other fences stay code
  let src2 = src.replace(/```(svg|xml)\n([\s\S]*?)```/gi,
    (_, lang, code) => (/<svg[\s>]/i.test(code) ? pushSvg(code) : pushCode(code)));
  src2 = src2.replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (_, lang, code) =>
    (/^html\d?$/i.test(lang || "") && /^\s*<(?:!doctype\s+html|html[\s>])/i.test(code)
      ? pushHtmlDoc(code) : pushCode(code)));
  // bare <svg>...</svg> in prose also renders — but only when the match STARTS
  // with a real svg open tag (`<svg>` / `<svg ` / `<svg/>`). Prose like
  // `<svg:foo>` or a quoted regex must stay text: otherwise the span gets
  // parsed as markup and garbage elements end up in the DOM.
  src2 = src2.replace(/<svg[\s>/][\s\S]*?<\/svg>/gi, m => (/<svg[\s>/]/i.test(m) ? pushSvg(m) : m));
  // ![alt](url) renders as an image; remote URLs fall back to /imgproxy if hotlink-blocked
  src2 = src2.replace(/!\[([^\]\n]*)\]\((https?:\/\/[^\s)]+|\/gen\/[^\s)]+)\)/g, (_, alt, url) => pushImg(alt, url));
  // Douyin links render as inline video cards. CJK punctuation is excluded from
  // the match so share text like "复制打开抖音…https://v.douyin.com/abc/ 复制此链接"
  // still yields a clean URL; runs after image extraction so ![..](..) links
  // are already consumed as sentinels.
  src2 = src2.replace(/https?:\/\/(?:[\w-]+\.)*(?:douyin|iesdouyin)\.com\/[^\s"'<>()\[\]{}`，。！？；：、）】」]+/gi, m => pushDouyin(m));
  // Xiaohongshu share links (xhslink.com short links and xiaohongshu.com
  // pages) render as the same kind of card, resolved via /api/xhs.
  src2 = src2.replace(/https?:\/\/(?:[\w-]+\.)*(?:xhslink\.com|xiaohongshu\.com)\/[^\s"'<>()\[\]{}`，。！？；：、）】」]+/gi, m => pushDouyin(m, "xhs"));
  // WeChat Channels share links (weixin.qq.com/sph/… and channels.weixin.qq.com)
  // render as the same kind of card, resolved via /api/sph.
  src2 = src2.replace(/https?:\/\/(?:[\w-]+\.)*(?:weixin\.qq\.com\/sph\/|channels\.weixin\.qq\.com\/)[^\s"'<>()\[\]{}`，。！？；：、）】」]+/gi, m => pushDouyin(m, "sph"));
  src2 = src2.replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => pushMath(t.trim(), true));
  src2 = src2.replace(/\\\[([\s\S]+?)\\\]/g, (_, t) => pushMath(t.trim(), true));
  src2 = src2.replace(/\\\(([\s\S]+?)\\\)/g, (_, t) => pushMath(t.trim(), false));
  src2 = src2.replace(/\$([^\s$](?:[^$\n]*?[^\s$])?)\$/g, (_, t) => pushMath(t, false));
  const escaped = esc(src2);
  const lines = escaped.split("\n");
  const isDelim = s => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(s);
  const isRow = s => s.trim() !== "" && s.indexOf("|") >= 0;
  const splitCells = s => s.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, "|"));
  const out = [];
  let ul = false, ol = false;
  let refsIn = false;
  let bqIn = false, statSeen = false;
  const closeLists = () => { if (ul) { out.push("</ul>"); ul = false; } if (ol) { out.push("</ol>"); ol = false; } };
  // Consecutive plain lines form one paragraph; soft line breaks inside it
  // become <br> so model-authored logical lines (bold lead-ins, episode
  // headings) stay on their own lines instead of being collapsed into a
  // wall of text (mobile layout fix, 2026-12-21).
  let para = [];
  const flushPara = () => { if (para.length) { out.push(`<p>${para.join("<br>")}</p>`); para = []; } };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    // GFM table: pipe header line immediately followed by a delimiter line
    if (i + 1 < lines.length && isDelim(lines[i + 1]) && isRow(raw) && !isDelim(raw)) {
      const aligns = splitCells(lines[i + 1]).map(c =>
        (c.startsWith(":") && c.endsWith(":")) ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : "");
      const head = splitCells(raw);
      const rows = [];
      let j = i + 2;
      while (j < lines.length && isRow(lines[j]) && !isDelim(lines[j])) { rows.push(splitCells(lines[j])); j++; }
      closeLists(); flushPara();
      let html = '<div class="tblwrap"><table><thead><tr>';
      for (let k = 0; k < head.length; k++) { const a = aligns[k] ? ` style="text-align:${aligns[k]}"` : ""; html += `<th${a}>${inline(head[k])}</th>`; }
      html += "</tr></thead><tbody>";
      for (const r of rows) {
        html += "<tr>";
        for (let k = 0; k < head.length; k++) { const a = aligns[k] ? ` style="text-align:${aligns[k]}"` : ""; html += `<td${a}>${inline(r[k] || "")}</td>`; }
        html += "</tr>";
      }
      html += "</tbody></table></div>";
      out.push(html);
      i = j - 1;
      continue;
    }
    const whole = raw.match(/^\s*\u0000C(\d+)\u0000\s*$/);
    if (whole) { closeLists(); flushPara(); out.push(codes[+whole[1]]); continue; }
    // Trailing reference section: render as a compact small-text hyperlink
    // list; anchor text is the site/title label, never the raw URL.
    if (refsIn) {
      flushPara();
      if (!raw.trim()) continue;
      const ref = refParse(raw);
      const refLike = ref.url || /^\s*(?:[-*]|\d+[.)])\s+/.test(raw) || /\[[^\]]+\]\(https?:\/\//.test(raw);
      if (refLike) {
        out.push(ref.url
          ? `<div class="ref-item"><a href="${esc(ref.url)}" target="_blank" rel="noopener noreferrer">${inline(ref.label)}</a>${ref.rest ? " " + inline(ref.rest) : ""}</div>`
          : `<div class="ref-item">${inline(ref.label)}</div>`);
        continue;
      }
      refsIn = false;
      out.push("</div>");
    } else if (refHeadTest(raw)) {
      closeLists(); flushPara();
      refsIn = true;
      const title = raw.replace(/^\s*(?:[-*]\s*|\d+[.)]\s*)+/, "").replace(/\s*[:：]\s*$/, "") || "参考来源";
      out.push(`<div class="refs"><div class="refs__title">${esc(title)}</div>`);
      continue;
    }
    // Blockquote data card (document style): a run of `>` lines becomes a
    // rounded card; bare number lines render as the big stat, a 来源： line
    // becomes the source chip, the line after a stat is the gray caption.
    const bq = raw.match(/^\s*&gt;\s?(.*)$/);
    if (bq) {
      flushPara();
      if (!bqIn) { closeLists(); out.push('<div class="doc-card">'); bqIn = true; statSeen = false; }
      const t = bq[1].trim();
      if (t) {
        if (/^\d+(?:\.\d+)?%?$/.test(t)) { out.push(`<div class="stat-num">${esc(t)}</div>`); statSeen = true; }
        else {
          const src = t.match(/^来源[:：]\s*(.+)$/);
          if (src) out.push(`<div class="src-chip">${inline(src[1])}</div>`);
          else out.push(`<div${statSeen ? ' class="doc-card__caption"' : ''}>${inline(t)}</div>`);
          statSeen = false;
        }
      }
      continue;
    }
    if (bqIn) { out.push("</div>"); bqIn = false; }
    const line = inline(raw);
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) { closeLists(); flushPara(); out.push(`<h${h[1].length}>${h[2]}</h${h[1].length}>`); continue; }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(raw)) { closeLists(); flushPara(); out.push("<hr>"); continue; }
    const uli = line.match(/^\s*[-*]\s+(.*)$/);
    if (uli) { flushPara(); if (ol) { out.push("</ol>"); ol = false; } if (!ul) { out.push("<ul>"); ul = true; } out.push(`<li>${uli[1]}</li>`); continue; }
    const oli = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (oli) { flushPara(); if (ul) { out.push("</ul>"); ul = false; } if (!ol) { out.push("<ol>"); ol = true; } out.push(`<li>${oli[2]}</li>`); continue; }
    if (!raw.trim()) {
      // blank line ends the paragraph; loose lists keep their items together
      const nxt = lines[i + 1] || "";
      flushPara();
      if (!/^\s*([-*]|\d+[.)])\s+/.test(nxt)) closeLists();
      continue;
    }
    closeLists();
    para.push(line);
  }
  flushPara();
  closeLists();
  if (refsIn) out.push("</div>");
  if (bqIn) out.push("</div>");
  // Group runs of 2+ consecutive image-only lines into a horizontal photo
  // strip (document-style layout reference); single images stay standalone.
  const imgLine = new RegExp("^\\s*" + NULCH + "I\\d+" + NULCH + "\\s*$");
  const merged = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    merged.push(run.length >= 2 ? '<div class="imgrow">' + run.join("") + "</div>" : run[0]);
    run = [];
  };
  for (const e of out) {
    if (imgLine.test(e)) { run.push(e); continue; }
    flush();
    merged.push(e);
  }
  flush();
  return merged.join("\n").replace(new RegExp(NULCH + "([CSIMD])([0-9]+)" + NULCH, "g"), (_, k, n) => {
    if (k === "C") return codes[+n];
    if (k === "S") return svgs[+n];
    if (k === "M") return renderMath(maths[+n]);
    if (k === "D") return dys[+n];
    return imgs[+n];
  });
}

// KaTeX is vendored under public/vendor/katex (loaded in index.html). If the
// script is not there yet (cold cache), keep the raw TeX readable in <code>.
function renderMath(m) {
  if (!m) return "";
  const katexGlobal = typeof window !== "undefined" ? window.katex : null;
  if (katexGlobal) {
    try { return katexGlobal.renderToString(m.tex, { displayMode: !!m.display, throwOnError: false }); } catch { }
  }
  return `<code>${esc(m.display ? "$$" + m.tex + "$$" : "$" + m.tex + "$")}</code>`;
}

// ---------------- chat rendering ----------------
const chatEl = $("chat");
const chatScroll = $("chatScroll");

// ---------------- Douyin cards ----------------
// Pasted Douyin links resolve to inline videos. Each URL is fetched once per
// page lifetime through the server's free parser (/api/douyin: tikwm + share
// page fallback) and cached, so re-renders never re-hit the API.
const DY_CACHE = new Map();
const dyEp = plat => plat === "sph" ? "api/sph" : plat === "xhs" ? "api/xhs" : "api/douyin";
function dyResolve(url, plat) {
  const ep = dyEp(plat);
  const key = ep + "|" + url;
  let p = DY_CACHE.get(key);
  if (!p) {
    p = fetch(ep + "?url=" + encodeURIComponent(url), { cache: "no-store" })
      .then(r => (r.ok ? r.json() : null)).catch(() => null);
    DY_CACHE.set(key, p);
  }
  return p;
}
// Spoken-audio transcript (口播文案): same endpoint with &transcribe=1, which
// runs local faster-whisper on the video's audio track. Cached per URL.
const DY_TR_CACHE = new Map();
function dyTranscribe(url, plat) {
  const ep = dyEp(plat);
  const key = ep + "|" + url;
  let p = DY_TR_CACHE.get(key);
  if (!p) {
    p = fetch(ep + "?url=" + encodeURIComponent(url) + "&transcribe=1", { cache: "no-store" })
      .then(r => (r.ok ? r.json() : null)).catch(() => null);
    DY_TR_CACHE.set(key, p);
  }
  return p;
}
function dyScan() {
  for (const card of chatEl.querySelectorAll(".dy-card:not(.dy-done)")) {
    card.classList.add("dy-done");
    const url = card.getAttribute("data-dy") || "";
    const platAttr = card.getAttribute("data-plat");
    const plat = platAttr === "xhs" || platAttr === "sph" ? platAttr : "douyin";
    const icon = plat === "sph" ? "📹 " : plat === "xhs" ? "📕 " : "🎬 ";
    const status = card.querySelector(".dy-card__status");
    const titleEl = card.querySelector(".dy-card__title");
    const video = card.querySelector(".dy-card__video");
    const meta = card.querySelector(".dy-card__meta");
    const fail = card.querySelector(".dy-card__fail");
    dyResolve(url, plat).then(r => {
      if (!r || (!r.play && !r.title)) {
        if (status) status.textContent = "解析失败";
        if (fail) fail.hidden = false;
        return;
      }
      if (r.title && titleEl) titleEl.textContent = icon + String(r.title).slice(0, 60);
      if (status) status.remove();
      const bits = [];
      if (r.author) bits.push("@ " + r.author);
      if (r.duration) { const d = Math.round(r.duration); bits.push(Math.floor(d / 60) + ":" + String(d % 60).padStart(2, "0")); }
      if (bits.length && meta) { meta.textContent = bits.join(" · "); meta.hidden = false; }
      if (video && r.play) {
        video.hidden = false;
        // Primary: through the server's /vidproxy, which controls the request
        // headers (the Douyin CDN applies referer-based rules that reject the
        // page origin). "_=" busts the browser cache for the proxy response.
        // Fallback: the direct CDN URL with no referrer.
        video.addEventListener("error", () => {
          if (video.dataset.dyRetried) { video.hidden = true; if (fail) fail.hidden = false; return; }
          video.dataset.dyRetried = "1";
          video.src = r.play;
        });
        video.src = "vidproxy?url=" + encodeURIComponent(r.play) + "&_=" + Date.now();
      } else if (fail) {
        fail.hidden = false;
      }
      // Kick off the free local speech recognition on the audio track; the
      // transcript lands in the collapsible block when ready (server caches it).
      const trBox = card.querySelector(".dy-card__tr");
      if (trBox && r.play && r.duration <= 1800) {
        trBox.hidden = false;
        const trSum = trBox.querySelector("summary");
        if (trSum) trSum.textContent = "口播文案（转写中…）";
        dyTranscribe(url, plat).then(tr => {
          const txt = tr && tr.transcript && tr.transcript.text ? String(tr.transcript.text) : "";
          if (!trSum) return;
          if (!txt) { trBox.hidden = true; return; }
          const trBody = trBox.querySelector(".dy-card__tr-text");
          if (trBody) trBody.textContent = txt;
          trSum.textContent = "口播文案";
        });
      }
    });
  }
}
// Cards can appear through any render path (full rebuild, load-older, streaming
// updates); watching added nodes covers them all without touching each call.
new MutationObserver(() => dyScan()).observe(chatEl, { childList: true, subtree: true });

// Decoded image sizes keyed by data URL. Re-renders (live sync, send
// completion) rebuild <img> nodes; without a reserved aspect ratio every late
// decode shifts the layout and the reading view jumps. New uploads also get
// w/h stored on the message so the desktop store carries them too.
const IMG_DIMS = new Map();

function renderImages(bubble, images) {
  if (!images || !images.length) return;
  const wrap = el("div", "msg-images");
  for (const img of images) {
    const im = document.createElement("img");
    const url = img.dataUrl || ("data:image/jpeg;base64," + img.b64);
    im.src = url;
    const dim = (img.w && img.h) ? img : IMG_DIMS.get(url);
    if (dim && dim.w && dim.h) im.style.aspectRatio = dim.w + " / " + dim.h;
    im.addEventListener("load", () => {
      if (!im.naturalWidth || !im.naturalHeight) return;
      IMG_DIMS.set(url, { w: im.naturalWidth, h: im.naturalHeight });
      if (!img.w) { img.w = im.naturalWidth; img.h = im.naturalHeight; }
    }, { once: true });
    wrap.append(im);
  }
  bubble.parentElement.insertBefore(wrap, bubble);
}

const CHEV = '<svg class="st-icon st-icon--sm st-chev" aria-hidden="true"><use href="host/icons/sprite.svg#i-chevron" xlink:href="host/icons/sprite.svg#i-chevron"/></svg>';
const THINK_ICON = '<svg class="st-icon st-icon--sm" aria-hidden="true"><use href="host/icons/sprite.svg#i-thinking" xlink:href="host/icons/sprite.svg#i-thinking"/></svg>';
const SEARCH_ICON = '<svg class="st-icon st-icon--sm" aria-hidden="true"><use href="host/icons/sprite.svg#i-search" xlink:href="host/icons/sprite.svg#i-search"/></svg>';

// ---------------- composer chips: reasoning effort + mode ----------------
// Same option sets the desktop composer offers (Ho / bN / RD in the host bundle).
const MODE_OPTS = [
  { value: "chat", icon: "i-chat", label: "Chat only", hint: "Just talk — cannot read your files or run commands" },
  { value: "manual", icon: "i-shield", label: "Ask first", hint: "Asks your permission before running commands or editing files" },
  { value: "plan", icon: "i-search", label: "Read only", hint: "Reads files and plans steps without changing anything" },
  { value: "bypass", icon: "i-bolt", label: "Auto", hint: "Reads, edits files, and runs commands automatically" },
];
function isQwen4Model() {
  const info = modelInfo($("modelSel").value);
  return /^qwen4/i.test(String((info && info.model.id) || ""));
}
function effortOpts() {
  return isQwen4Model()
    ? { labels: ["Off", "Low", "High", "X-High"], def: "High" }
    : { labels: ["Off", "Low", "Medium", "High", "Max"], def: "Medium" };
}
function curThinking() {
  const e = effortOpts();
  const t = session && session.preferences && session.preferences.thinking;
  return e.labels.includes(t) ? t : e.def;
}
function curMode() {
  const m = session && session.preferences && session.preferences.mode;
  return MODE_OPTS.some(o => o.value === m) ? m : "bypass";
}
function renderChips() {
  $("effortLabel").textContent = curThinking();
  const o = MODE_OPTS.find(x => x.value === curMode()) || MODE_OPTS[3];
  $("modeLabel").textContent = o.label;
  $("modeIconUse").setAttribute("href", "host/icons/sprite.svg#" + o.icon);
}

let chipMenu = null;
function closeChipMenu() {
  if (!chipMenu) return;
  chipMenu.el.remove(); chipMenu = null;
  $("btnEffort").setAttribute("aria-expanded", "false");
  $("btnMode").setAttribute("aria-expanded", "false");
}
function openChipMenu(kind, anchor) {
  closeChipMenu();
  const menu = el("div", "menu");
  menu.setAttribute("role", "menu");
  const items = kind === "effort"
    ? effortOpts().labels.map(l => ({ label: l, checked: l === curThinking(), on: () => setThinking(l) }))
    : MODE_OPTS.map(o => ({ label: o.label, hint: o.hint, icon: o.icon, checked: o.value === curMode(), on: () => setMode(o.value) }));
  for (const it of items) {
    const b = el("button", "menu__item");
    b.type = "button";
    b.setAttribute("role", "menuitemradio");
    b.setAttribute("aria-checked", it.checked ? "true" : "false");
    b.innerHTML = (it.icon ? `<svg class="st-icon" aria-hidden="true"><use href="host/icons/sprite.svg#${it.icon}" xlink:href="host/icons/sprite.svg#${it.icon}"/></svg>` : "")
      + `<span>${it.label}${it.hint ? `<span class="menu__hint">${it.hint}</span>` : ""}</span>`;
    b.onclick = () => { closeChipMenu(); it.on(); };
    menu.append(b);
  }
  document.body.append(menu);
  const r = anchor.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + "px";
  menu.style.top = Math.max(8, r.top - menu.offsetHeight - 8) + "px";
  chipMenu = { el: menu };
  anchor.setAttribute("aria-expanded", "true");
}
function setThinking(label) {
  if (!session) newSession();
  session.preferences = session.preferences || {};
  session.preferences.thinking = label;
  renderChips();
  saveSession(session);
}
function setMode(value) {
  if (!session) newSession();
  session.preferences = session.preferences || {};
  session.preferences.mode = value;
  renderChips();
  saveSession(session);
  fetch("/api/chat/mode", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: session.id, mode: value }),
  }).catch(() => { });
}
$("btnEffort").onclick = (ev) => { ev.stopPropagation(); chipMenu ? closeChipMenu() : openChipMenu("effort", $("btnEffort")); };
$("btnMode").onclick = (ev) => { ev.stopPropagation(); chipMenu ? closeChipMenu() : openChipMenu("mode", $("btnMode")); };
document.addEventListener("click", (ev) => { if (chipMenu && !chipMenu.el.contains(ev.target)) closeChipMenu(); });
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeChipMenu(); });

function iconBtn(icon, title) {
  const btn = el("button", "st-btn st-btn--icon");
  btn.type = "button";
  btn.title = title;
  btn.setAttribute("aria-label", title);
  btn.innerHTML = `<svg class="st-icon st-icon--sm"><use href="host/icons/sprite.svg#${icon}" xlink:href="host/icons/sprite.svg#${icon}"/></svg>`;
  return btn;
}

// Compact relative time like the desktop footer ("5m前"); full date on hover.
function timeEl(iso) {
  const t = el("time");
  const ts = Date.parse(iso || "");
  if (!isFinite(ts)) return t;
  const s = (Date.now() - ts) / 1000;
  t.textContent = s < 60 ? "刚刚" : s < 3600 ? Math.floor(s / 60) + "m前"
    : s < 86400 ? Math.floor(s / 3600) + "h前"
      : (new Date(ts).getMonth() + 1) + "/" + new Date(ts).getDate();
  t.title = new Date(ts).toLocaleString();
  t.setAttribute("datetime", iso);
  return t;
}

function makeMsg(role, modelLabel, msg) {
  const m = el("div", "st-msg st-msg--" + role);
  const b = el("div", "st-bubble");
  m.append(b);
  const meta = el("div", "st-msg__meta");
  const actions = el("div", "st-msg__actions");
  const copy = iconBtn("i-copy", "复制");
  copy.onclick = () => navigator.clipboard?.writeText(msg ? msgText(msg.content) : (b.innerText || ""));
  const tm = timeEl(msg && msg.at);
  const parts = tm.textContent ? [tm, actions] : [actions];
  if (role === "assistant") {
    const name = el("span"); name.textContent = modelLabel || "";
    // Per-answer share: rasterize just this reply (long image / PDF) via the
    // server export mode (?export=<id>&msg=<index>); index resolved on click.
    const png = iconBtn("i-image", "分享为长图");
    png.onclick = () => exportOpen("png", msg);
    const pdf = iconBtn("i-file", "分享为 PDF");
    pdf.onclick = () => exportOpen("pdf", msg);
    actions.append(copy, png, pdf);
    meta.append(name, ...parts);
  } else {
    // User messages get the desktop-style footer too (time + copy + quote);
    // host.css keeps it visible on touch devices (@media hover:none).
    const quote = iconBtn("i-quote", "引用");
    quote.onclick = () => {
      const t = msgText((msg && msg.content) || "");
      if (!t) return;
      input.value = input.value ? input.value + "\n" + t : t;
      input.focus();
      input.style.height = "auto";
      input.style.height = Math.min(input.scrollHeight, 160) + "px";
    };
    actions.append(copy, quote);
    meta.append(...parts);
  }
  m.append(meta);
  return { m, b };
}

function thinkingBlock(thinking) {
  const d = el("details", "st-collapse");
  d.innerHTML = `<summary>${THINK_ICON}思考过 ${CHEV}</summary>`;
  const body = el("div", "st-collapse__body think-body");
  body.innerHTML = md(thinking);
  d.append(body);
  return d;
}

// A saved tool call (web_search / web_fetch) shown as a collapsed block, like
// the thinking block. `t` is one entry of a message's `tools` array.
function toolLabel(t) {
  const a = (t && t.args) || {};
  const q = a.query || (t && t.query) || "";
  switch (t && t.name) {
    case "web_search": return "联网搜索：" + q;
    case "web_fetch": return "打开网页：" + (a.url || (t && t.url) || "");
    case "web_image": return "图片搜索：" + (q || a.alt || "");
    case "gen_image": return "本地生图：" + (a.prompt || "");
    case "remember": return "记住：" + (a.text || "");
    case "recall": return "回忆：" + (q || a.query || "");
    case "parse_douyin": return "🎬 解析抖音：" + (a.url || "");
    case "parse_xhs": return "📕 解析小红书：" + (a.url || "");
    case "parse_sph": return "📹 解析视频号：" + (a.url || "");
    case "write": {
      const fp = String(a.file_path || "");
      const base = fp ? (fp.split(/[\\/]/).pop() || fp) : "";
      return base ? "写入文件：" + base : "写入文件";
    }
    default: return "工具调用：" + ((t && t.name) || "tool") + (q ? " " + q : "");
  }
}
// Engine `write` tool that produced an HTML file: the full document travels in
// the saved tool args, so render it inline — phones cannot open the desktop-side
// file path, and a collapsed "write" row hides the whole page today.
function isHtmlWrite(t) {
  const a = (t && t.args) || {};
  return !!(t && t.name === "write" && /\.html?$/i.test(String(a.file_path || "")) &&
    typeof a.content === "string" && a.content.trim().length > 0);
}
function htmlPreview(content, filePath) {
  const wrap = el("div", "html-prev");
  const bar = el("div", "html-prev__bar");
  const name = el("span", "html-prev__name muted");
  name.textContent = String(filePath || "").split(/[\\/]/).pop() || "页面";
  const open = el("button", "html-prev__btn");
  open.type = "button";
  open.textContent = "新标签打开";
  // The server-served view page carries the page plus a "save as long image"
  // button (server-side raster), so a phone can capture the whole page.
  open.onclick = () => {
    const q = new URLSearchParams({ id: String(curId || ""), p: String(filePath || "") });
    window.open("/view.html?" + q.toString(), "_blank");
  };
  bar.append(name, open);
  const ifr = el("iframe", "html-prev__frame");
  // Opaque origin: generated pages keep their scripts/charts but cannot touch
  // the app DOM or storage. In export mode the frames are same-origin so the
  // exporter can grow each one to its full content height.
  ifr.setAttribute("sandbox", EXPORT_ID
    ? "allow-scripts allow-popups allow-modals allow-same-origin"
    : "allow-scripts allow-popups allow-modals");
  if (EXPORT_ID) {
    // No lazy loading: the raster needs every preview painted up front.
    ifr.srcdoc = content;
    ifr.addEventListener("load", () => {
      try {
        const h = ifr.contentDocument && ifr.contentDocument.documentElement.scrollHeight;
        if (h) ifr.style.height = Math.min(h + 4, 30000) + "px";
      } catch { }
    });
  } else if (typeof IntersectionObserver !== "undefined") {
    // Lazy-load the page: a collapsed group can hold several previews and parsing
    // them all up front janks the initial render; load on first visibility.
    const io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (en.isIntersecting) { ifr.srcdoc = content; io.disconnect(); break; }
      }
    });
    io.observe(ifr);
  } else {
    ifr.srcdoc = content;
  }
  wrap.append(bar, ifr);
  return wrap;
}
// Consecutive tool calls collapse into ONE slim strip (ChatGPT-style) instead of
// stacking a full-width bar per call; individual calls stay expandable inside.
function toolGroupBlock(tools) {
  if (tools.length === 1) return toolBlock(tools[0]);
  const label = "使用了 " + tools.length + " 个工具";
  const d = el("details", "st-collapse tool-collapse tool-group");
  d.innerHTML = `<summary>${SEARCH_ICON}${esc(label)}${CHEV}</summary>`;
  const body = el("div", "st-collapse__body tool-body tool-group-body");
  for (const t of tools) body.append(toolBlock(t));
  d.append(body);
  return d;
}
// The rendered page gets its own card BELOW the (collapsed) group: the group
// stays a slim "N tools" strip instead of auto-expanding dozens of rows, while
// the page remains visible without an extra tap.
function htmlPreviewStrip(tools) {
  const done = tools.filter((t) => isHtmlWrite(t) && t.state === "done" && !t.error);
  if (!done.length) return null;
  const wrap = el("div", "html-strip");
  for (const t of done) wrap.append(htmlPreview(t.args.content, t.args.file_path));
  return wrap;
}
function toolBlock(t) {
  const d = el("details", "st-collapse tool-collapse");
  d.innerHTML = `<summary>${SEARCH_ICON}${esc(toolLabel(t))}${CHEV}</summary>`;
  const body = el("div", "st-collapse__body tool-body");
  const prev = isHtmlWrite(t) && t.state === "done" && !t.error ? htmlPreview(t.args.content, t.args.file_path) : null;
  if (t.state === "running") {
    body.innerHTML = '<span class="muted">正在查询…</span>';
  } else if (t.error) {
    body.innerHTML = '<span class="muted">查询失败：' + esc(t.text || "网络不可用") + "</span>";
  } else if (prev) {
    body.append(prev);
    d.open = true; // show the page right away, no extra tap
  } else if (Array.isArray(t.results) && t.results.length) {
    // Some saved results carry url+snippet but no title; fall back to the url.
    body.innerHTML = t.results.map(r =>
      `<div class="tool-res"><a href="${esc(r.url || "#")}" target="_blank" rel="noopener noreferrer">${esc(r.title || r.url || "链接")}</a>` +
      (r.snippet ? `<div class="tool-res__snippet">${esc(r.snippet)}</div>` : "") + "</div>").join("");
  } else if (t.name === "web_fetch") {
    body.innerHTML = '<span class="muted">已打开 ' + esc(t.title || t.url || "") + "（" + ((t.text || "").length) + " 字）</span>";
  } else {
    body.innerHTML = '<span class="muted">没有结果。</span>';
  }
  d.append(body);
  return d;
}

const EMPTY_HTML = '<div class="chat-intro"><img src="host/brand/strata-mark-light.svg" alt="">' +
  '<h1>Strata</h1>' +
  '<p>模型运行在这台电脑上，数据不出本机。<br>在上方选择模型，输入消息开始对话。</p></div>';

function msgText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter(p => p && p.type === "text").map(p => p.text).join("\n");
  return "";
}

// ---------------- large-session virtualization ----------------
// Huge chats (hundreds of messages, ~MB-sized) are slow to build and scroll.
// Only the most recent RENDER_BATCH messages are rendered; a "load older" bar
// at the top prepends earlier batches on demand while keeping the scroll
// position anchored. renderedCount persists across re-renders of the SAME
// session (e.g. after a send), so batches the user loaded stay loaded.
const RENDER_BATCH = 40;
let renderedCount = 0;   // messages currently in the DOM (tail of the session)
let renderedFor = null;  // id of the session those messages belong to

function msgNode(msg) {
  const { m, b } = makeMsg(msg.role, msg.model || "", msg);
  if (msg && msg.id) m.dataset.mid = msg.id; // lets inline previews link to /view.html?id=&m=
  if (msg.role === "user" && msg.images) renderImages(b, msg.images);
  if (msg.role === "assistant" && msg.reasoning) m.insertBefore(thinkingBlock(msg.reasoning), b);
  if (msg.role === "assistant" && Array.isArray(msg.tools) && msg.tools.length) {
    const g = toolGroupBlock(msg.tools);
    m.insertBefore(g, b);
    if (msg.tools.length > 1) {
      const strip = htmlPreviewStrip(msg.tools);
      if (strip) g.after(strip);
    }
  }
  const text = msgText(msg.content);
  if (text) b.innerHTML = md(text);
  return m;
}

function loadOlder() {
  const c = session;
  if (!c) return;
  const inner = innerScrolling();
  const beforeTop = inner ? chatScroll.scrollTop : (window.scrollY || document.documentElement.scrollTop);
  const beforeH = inner ? chatScroll.scrollHeight : document.documentElement.scrollHeight;
  const from = Math.max(0, c.messages.length - renderedCount - RENDER_BATCH);
  const to = c.messages.length - renderedCount;
  if (from >= to) return;
  const bar = chatEl.querySelector(".load-older");
  const anchor = bar || chatEl.firstChild;
  const nodes = [];
  for (let k = from; k < to; k++) nodes.push(msgNode(c.messages[k]));
  renderedCount = c.messages.length - from;
  for (const n of nodes) chatEl.insertBefore(n, anchor);
  if (bar) {
    if (from === 0) bar.remove();
    else bar.textContent = "加载更早的消息（还有 " + from + " 条）";
  }
  // Keep the viewport on the same content after prepending above it. Exception:
  // when the click happened with the bar at the very top (the usual flow right
  // after opening a chat), jump to the bottom of the newly loaded batch instead,
  // so the user actually sees what was loaded.
  const afterH = inner ? chatScroll.scrollHeight : document.documentElement.scrollHeight;
  const delta = afterH - beforeH;
  const barH = bar ? bar.offsetHeight : 0;
  const viewH = inner ? chatScroll.clientHeight : window.innerHeight;
  const target = (bar && beforeTop <= barH + 48) ? Math.max(0, delta - viewH) : beforeTop + delta;
  if (inner) chatScroll.scrollTop = target;
  else window.scrollTo(0, target);
}

// toBottom: pin to the newest message after the rebuild. Defaults to the
// stick-to-bottom intent so a re-render mid-read never yanks the view, while
// opening a chat or sending still lands at the bottom.
function renderChat(opts) {
  const toBottom = opts && opts.toBottom != null ? opts.toBottom : followBottom;
  const keep = scrollInfo(); // rebuilding wipes scrollHeight; save the position
  chatEl.innerHTML = "";
  renderChips();
  const c = session;
  if (EXPORT_ID && c) {
    // Shareable header: title + date, the only chrome an export keeps.
    const head = el("div", "export-head");
    const t = String(c.title || (chatList.find(x => x.id === c.id) || {}).title || "Strata 对话");
    head.innerHTML = `<h1>${esc(t)}</h1><p class="muted">${esc(new Date().toLocaleDateString("zh-CN"))} · Strata</p>`;
    chatEl.append(head);
  }
  // Single-answer share (?export=<id>&msg=<index>): rasterize just that one
  // reply (with its tool group / preview strip) instead of the whole chat.
  if (EXPORT_ID && c && EXPORT_MSG != null) {
    const idx = Number(EXPORT_MSG);
    if (idx >= 0 && idx < c.messages.length) {
      chatEl.append(msgNode(c.messages[idx]));
      renderedCount = 1;
      renderedFor = c.id || null;
      markExportReady();
      return;
    }
  }
  if (!c || !c.messages.length) {
    chatEl.append(el("div", null, EMPTY_HTML));
    renderedCount = 0;
    renderedFor = c && c.id ? c.id : null;
    if (EXPORT_ID) markExportReady();
    return;
  }
  // Key on the chat id, not object identity: a live-sync refetch (openChat)
  // swaps the session object, and loaded batches should survive that.
  const cid = c.id || null;
  if (renderedFor !== cid) { renderedFor = cid; renderedCount = 0; }
  // Export rasterizes the WHOLE conversation: no virtualization, no "load
  // older" bar — every message must be in the DOM.
  renderedCount = EXPORT_ID
    ? c.messages.length
    : Math.min(c.messages.length, Math.max(renderedCount, RENDER_BATCH));
  const from = c.messages.length - renderedCount;
  if (from > 0) {
    const bar = el("button", "load-older");
    bar.type = "button";
    bar.textContent = "加载更早的消息（还有 " + from + " 条）";
    bar.onclick = loadOlder;
    chatEl.append(bar);
  }
  for (let i = from; i < c.messages.length; i++) chatEl.append(msgNode(c.messages[i]));
  if (toBottom) scrollBottomNow();
  else {
    const i = scrollInfo();
    const top = Math.min(keep.top, i.max);
    if (innerScrolling()) chatScroll.scrollTop = top;
    else window.scrollTo(0, top);
  }
  if (EXPORT_ID) markExportReady();
}

// Export handshake: the server's headless Chrome polls
// window.__EXPORT_READY__ before rasterizing. Set it once fonts, images and
// embedded preview frames have all settled, so the raster is complete.
function markExportReady() {
  const tasks = [];
  if (document.fonts && document.fonts.ready) tasks.push(document.fonts.ready.catch(() => { }));
  for (const ifr of chatEl.querySelectorAll("iframe")) {
    tasks.push(new Promise(res => {
      if (ifr.contentDocument && ifr.contentDocument.readyState === "complete") return res();
      ifr.addEventListener("load", res, { once: true });
      setTimeout(res, 12000);
    }));
  }
  for (const img of chatEl.querySelectorAll("img")) {
    if (img.complete) continue;
    tasks.push(new Promise(res => {
      img.addEventListener("load", res, { once: true });
      img.addEventListener("error", res, { once: true });
      setTimeout(res, 12000);
    }));
  }
  // Douyin cards resolve asynchronously too; wait for their videos (or failure)
  // so an exported share shows the frame, not the "解析中…" placeholder.
  for (const v of chatEl.querySelectorAll("video.dy-card__video")) {
    if (v.readyState >= 1) continue;
    tasks.push(new Promise(res => {
      v.addEventListener("loadeddata", res, { once: true });
      v.addEventListener("error", res, { once: true });
      setTimeout(res, 12000);
    }));
  }
  Promise.all(tasks).then(() => setTimeout(() => {
    requestAnimationFrame(() => { window.__EXPORT_READY__ = true; });
  }, 400));
}

// ---------------- attachments ----------------
$("btnAttach").onclick = () => $("fileInput").click();
// Phone galleries often export HEIC/AVIF, which Chrome cannot decode: the chip
// and chat then show a broken icon and the vision model gets garbage. Sniff the
// magic bytes; anything not natively decodable goes through /api/img-convert
// (server-side ffmpeg) so we always store real JPEG bytes.
async function normalizeImage(file) {
  const dataUrl = await new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(file); });
  const b64 = dataUrl.split(",")[1];
  const known = /^(iVBORw0KGgo|\/9j\/|R0lGOD|UklGR)/.test(b64); // png / jpeg / gif / webp
  if (known) return { dataUrl, b64 };
  let head = "";
  try { head = atob(b64.slice(0, 16)); } catch { }
  if (head.slice(4, 8) !== "ftyp") return { dataUrl, b64 }; // unknown but readable: keep
  try {
    const r = await fetch("api/img-convert", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ b64 }),
    });
    if (r.ok) {
      const j = await r.json();
      if (j && j.dataUrl) return { dataUrl: j.dataUrl, b64: j.b64 };
    }
  } catch { }
  return { dataUrl, b64 }; // no converter available: keep original bytes
}
$("fileInput").onchange = async () => {
  for (const f of $("fileInput").files) {
    if (!f.type.startsWith("image/") && !/\.(png|jpe?g|gif|webp|heic|heif|avif)$/i.test(f.name || "")) continue;
    attachments.push(await normalizeImage(f));
  }
  $("fileInput").value = "";
  renderAttachBar();
};
function updateSendEnabled() {
  const b = $("btnSend");
  if (b) b.disabled = !input.value.trim() && !attachments.length;
}
function renderAttachBar() {
  const bar = $("attachBar"); bar.innerHTML = "";
  bar.hidden = !attachments.length;
  updateSendEnabled();
  attachments.forEach((a, i) => {
    const chip = el("div", "attach-chip");
    const im = document.createElement("img"); im.src = a.dataUrl;
    const x = el("button", null, "✕");
    x.onclick = () => { attachments.splice(i, 1); renderAttachBar(); };
    chip.append(im, x); bar.append(chip);
  });
}

// ---------------- voice input ----------------
// Uses the browser's built-in speech recognition (Chrome/Edge/Android Chrome/
// iOS Safari). Needs a secure context, so phones should use the https address.
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
let recog = null, voiceWanted = false, voiceBase = "";

function toast(text) {
  let t = document.querySelector(".toast");
  if (!t) { t = el("div", "toast"); document.body.append(t); }
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => t.classList.remove("show"), 3500);
}

function setVoiceUI(on) {
  const b = $("btnVoice");
  b.classList.toggle("listening", on);
  b.setAttribute("aria-pressed", on ? "true" : "false");
  b.title = on ? "停止语音输入" : "语音输入";
  input.placeholder = on ? "正在聆听…（说完点麦克风停止）" : "向 Strata 发消息…";
  if (on) input.focus();
}

function stopVoice() {
  voiceWanted = false;
  if (recog) { try { recog.stop(); } catch { } }
  setVoiceUI(false);
}

// ---- local-STT fallback (MediaRecorder -> /api/stt) ----
// Android browsers often cannot reach the vendor speech service behind the
// Web Speech API; in that case (or when it is missing) we record the mic and
// transcribe on this machine with faster-whisper instead.
let recorder = null, recChunks = [], recStream = null;

function startRecorder(fellBack) {
  toast(fellBack
    ? "浏览器语音服务连不上，改用本机识别：说完再点麦克风结束。"
    : "本机语音识别：说完再点麦克风结束。");
  navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
    recStream = stream;
    recChunks = [];
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) recChunks.push(e.data); };
    recorder.onstop = async () => {
      const blob = new Blob(recChunks, { type: recorder.mimeType || "audio/webm" });
      recStream.getTracks().forEach((t) => t.stop());
      recStream = null;
      setVoiceUI(false);
      if (blob.size < 2000) { toast("没录到声音。"); return; }
      toast("本地识别中…");
      try {
        const r = await fetch("/api/stt", { method: "POST", headers: { "content-type": blob.type }, body: blob });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || r.status);
        if (j.text) {
          input.value = [voiceBase, j.text].filter(Boolean).join("\n");
          input.style.height = "auto";
          input.style.height = Math.min(input.scrollHeight, 160) + "px";
        } else toast("没听清，再试一次。");
      } catch (e) {
        toast("本地识别失败：" + (e.message || e));
      }
    };
    recorder.start();
    setVoiceUI(true);
  }).catch(() => toast("麦克风权限被拒绝，请在浏览器地址栏允许麦克风。"));
}

function stopRecorder() {
  voiceWanted = false;
  if (recorder && recorder.state !== "inactive") { try { recorder.stop(); } catch { } }
  else setVoiceUI(false);
}

function startVoice() {
  if (!SpeechRec || !navigator.mediaDevices) { startRecorder(true); return; }
  try { recog = new SpeechRec(); } catch { startRecorder(true); return; }
  recog.lang = "zh-CN";
  recog.continuous = true;
  recog.interimResults = true;
  let finalText = "";
  voiceBase = input.value.trim();
  voiceWanted = true;
  recog.onstart = () => setVoiceUI(true);
  recog.onresult = (e) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) finalText += r[0].transcript;
      else interim += r[0].transcript;
    }
    const spoken = (finalText + interim).trim();
    input.value = [voiceBase, spoken].filter(Boolean).join("\n");
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 160) + "px";
  };
  recog.onerror = (e) => {
    if (e.error === "no-speech") return; // just silence — keep listening
    // The vendor speech service is unreachable or misbehaving (common on
    // Android / CN networks and on Huawei browsers): for ANY service-side
    // error fall back to recording the mic + local faster-whisper
    // transcription, unless the user just stopped dictation themselves.
    const serviceErr = e.error !== "not-allowed" && e.error !== "audio-capture";
    if (serviceErr) {
      const wanted = voiceWanted;
      stopVoice();
      const busy = recorder && recorder.state !== "inactive";
      if (wanted && !busy && window.isSecureContext && navigator.mediaDevices && window.MediaRecorder) {
        startRecorder(true);
        return;
      }
      if (wanted) toast(!window.isSecureContext ? "此页面不是 https，浏览器不让用麦克风。请改用 https 地址打开。" : "语音识别失败：" + e.error);
      return;
    }
    const msg = (e.error === "not-allowed")
      ? (window.isSecureContext ? "麦克风权限被拒绝，请在浏览器地址栏允许麦克风。" : "此页面不是 https，浏览器不让用麦克风。请改用 https 地址打开。")
      : "没有找到麦克风。";
    toast(msg);
    stopVoice();
  };
  recog.onend = () => {
    // Chrome ends continuous recognition after pauses; restart while the user
    // still wants to dictate.
    if (voiceWanted) { try { recog.start(); } catch { } }
    else setVoiceUI(false);
  };
  try { recog.start(); } catch { toast("无法启动语音识别。"); }
}

if (SpeechRec || navigator.mediaDevices) {
  $("btnVoice").hidden = false;
  $("btnVoice").onclick = () => {
    if (recorder && recorder.state !== "inactive") stopRecorder();
    else if (voiceWanted) stopVoice();
    else startVoice();
  };
}

// ---------------- settings ----------------
const tempSlider = $("tempSlider"), tempOut = $("tempOut"), maxTokens = $("maxTokens"), sysPrompt = $("sysPrompt");
function loadSettings() {
  tempSlider.value = data.settings.temperature ?? 0.7;
  tempOut.textContent = Number(tempSlider.value).toFixed(2);
  maxTokens.value = data.settings.maxTokens || 0;
  sysPrompt.value = data.settings.system || "";
}
tempSlider.oninput = () => { tempOut.textContent = Number(tempSlider.value).toFixed(2); data.settings.temperature = Number(tempSlider.value); store.save(data); };
maxTokens.onchange = () => { data.settings.maxTokens = Math.max(0, parseInt(maxTokens.value, 10) || 0); maxTokens.value = data.settings.maxTokens; store.save(data); };
sysPrompt.onchange = () => { data.settings.system = sysPrompt.value; store.save(data); };

// ---------------- composer / sending ----------------
const input = $("input");
input.addEventListener("input", () => {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 160) + "px";
  updateSendEnabled();
});
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("composerForm").requestSubmit(); }
});
$("composerForm").onsubmit = (e) => { e.preventDefault(); send(); };
$("btnStop").onclick = () => { if (aborter) aborter.abort(); };

function setSending(on) {
  sending = on;
  $("btnSend").hidden = on;
  $("btnStop").hidden = !on;
  if ($("statusPill")) $("statusPill").dataset.state = on ? "generating" : "";
}

function buildPayloadMessages() {
  const out = [];
  const sys = (data.settings.system || "").trim();
  if (sys) out.push({ role: "system", content: sys });
  for (const m of session.messages) {
    if (m.role === "user" && m.images && m.images.length) {
      const content = [];
      if (msgText(m.content)) content.push({ type: "text", text: msgText(m.content) });
      for (const i of m.images) content.push({ type: "image_url", image_url: { url: i.dataUrl } });
      out.push({ role: "user", content });
    } else if (m.role === "assistant" && Array.isArray(m.tools) && m.tools.length) {
      // Replay saved tool calls so the model sees its earlier search results.
      out.push({
        role: "assistant", content: msgText(m.content) || null,
        tool_calls: m.tools.map(t => ({ id: t.id, type: "function", function: { name: t.name, arguments: JSON.stringify(t.args || {}) } })),
      });
      for (const t of m.tools) out.push({ role: "tool", tool_call_id: t.id, name: t.name, content: t.text || "" });
    } else {
      out.push({ role: m.role, content: msgText(m.content) });
    }
  }
  return out;
}

async function send() {
  if (sending) return;
  if (voiceWanted) stopVoice();
  const model = $("modelSel").value;
  const text = input.value.trim();
  if (!model) { alert("没有可用模型，请检查后端是否在线。"); return; }
  if (!text && !attachments.length) return;

  if (!session) newSession();
  const c = session;
  sending = true; // block event-driven openChat swaps for the whole send
  const userMsg = { id: genId("m_"), role: "user", content: text, at: new Date().toISOString() };
  if (attachments.length) userMsg.images = attachments.slice();
  c.messages.push(userMsg);
  if (!c.title) c.title = (text || "图片对话").slice(0, 40);
  input.value = ""; input.style.height = "auto";
  attachments = []; renderAttachBar();
  renderConvList();
  // Pressing send is intent to watch the answer: re-arm stick-to-bottom so
  // streaming follows the fresh output even if the user read mid-chat before.
  followBottom = true; upAccum = 0; userNavAt = 0;
  renderChat();
  await saveSession(c);

  const emptyNow = chatEl.querySelector(".chat-intro");
  if (emptyNow) emptyNow.remove();
  const info = modelInfo(model);
  const { m, b } = makeMsg("assistant", info ? info.model.label : model);
  b.classList.add("cursor");
  const thinkWrap = el("details", "st-collapse");
  thinkWrap.hidden = true;
  thinkWrap.innerHTML = `<summary>${THINK_ICON}思考过 ${CHEV}</summary>`;
  const thinkBody = el("div", "st-collapse__body think-body");
  thinkWrap.append(thinkBody);
  m.insertBefore(thinkWrap, b);
  chatEl.append(m);
  scrollBottomNow();

  setSending(true);
  aborter = new AbortController();
  const payload = {
    model,
    messages: buildPayloadMessages(),
    temperature: data.settings.temperature ?? 0.7,
    stream_options: { include_usage: true },
    thinking: curThinking(),
    mode: curMode(),
  };
  if (data.settings.maxTokens > 0) payload.max_tokens = data.settings.maxTokens;

  let content = "", thinking = "", errText = "", usage = null;
  const t0 = Date.now(); let ttft = 0;

  // Tool activity (web search / web fetch) arrives as {"tool":{...}} events and
  // is shown as collapsed blocks inside the assistant message, like the thinking
  // block. Entries are stored on the saved message so replays and the desktop
  // app keep the same record.
  const toolCalls = [];
  let groupWrap = null, prevWrap = null;
  const refreshToolGroup = () => {
    const g = toolGroupBlock(toolCalls);
    if (groupWrap) groupWrap.replaceWith(g); else m.insertBefore(g, b);
    groupWrap = g;
    const p = toolCalls.length > 1 ? htmlPreviewStrip(toolCalls) : null;
    if (p) { if (prevWrap) prevWrap.replaceWith(p); else g.after(p); }
    else if (prevWrap) prevWrap.remove();
    prevWrap = p;
  };
  const onToolEvent = (t) => {
    let e = t.id ? toolCalls.find(x => x.id === t.id) : null;
    if (!e) {
      e = { id: t.id || "tool_" + toolCalls.length, name: t.name || "tool", args: t.args || {}, state: "running" };
      toolCalls.push(e);
    }
    if (t.name) e.name = t.name;
    if (t.args) e.args = t.args;
    if (t.state === "done") {
      e.state = "done";
      e.results = t.results || null; e.title = t.title; e.url = t.url;
      e.error = !!t.error; e.text = t.text || "";
    } else if (t.state === "error") {
      e.state = "error"; e.error = true; e.text = t.error || "";
    } else {
      e.state = "running";
    }
    refreshToolGroup();
    if (followBottom) scrollBottomNow();
  };
  // Coalesce token bursts into one paint per animation frame. Re-parsing the
  // whole answer (KaTeX included) on every token janks mobile scrolling and
  // makes the view drift while new text arrives below.
  let streamRenderQueued = false;
  const queueStreamRender = () => {
    if (streamRenderQueued) return;
    streamRenderQueued = true;
    requestAnimationFrame(() => {
      streamRenderQueued = false;
      b.innerHTML = md(content);
      if (thinking) { thinkWrap.hidden = false; thinkBody.innerHTML = md(thinking); }
      if (followBottom) scrollBottomNow();
    });
  };
  try {
    const r = await fetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: aborter.signal,
      body: JSON.stringify(payload),
    });
    if (!r.ok || !r.body) {
      let msg = "HTTP " + r.status;
      try { const j = await r.json(); if (j.error) msg = j.error; } catch { }
      throw new Error(msg);
    }
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf("\n\n")) >= 0) {
        const rawEvent = buf.slice(0, sep); buf = buf.slice(sep + 2);
        for (const line of rawEvent.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const payloadEv = line.slice(5).trim();
          if (payloadEv === "[DONE]") continue;
          let j; try { j = JSON.parse(payloadEv); } catch { continue; }
          if (j.error) { errText = String(j.error); continue; }
          if (j.usage) usage = j.usage;
          if (j.tool) { onToolEvent(j.tool); continue; }
          const d = j.delta || (j.choices && j.choices[0] && j.choices[0].delta) || {};
          if (!ttft && (d.content || d.reasoning_content)) ttft = Date.now();
          if (d.content) content += d.content;
          if (d.reasoning_content) thinking += d.reasoning_content;
          queueStreamRender();
        }
      }
    }
  } catch (e) {
    if (e.name !== "AbortError") errText = errText || String(e.message || e);
  }
  setSending(false); aborter = null;
  b.classList.remove("cursor");
  if (errText) b.append(el("div", "err-line", "⚠️ " + esc(errText)));
  // Persist the failure into the stored message. An empty bubble leaves no clue
  // after a reload and gives the model nothing to react to on the next turn, so
  // when nothing was produced, save the error text in its place.
  if (!content && errText) content = "⚠️ " + errText;
  // Store the reply in the desktop app's shape so both sides show the same stats.
  const inTok = usage && usage.prompt_tokens != null ? usage.prompt_tokens : null;
  const outTok = usage && usage.completion_tokens != null ? usage.completion_tokens : null;
  const asst = {
    id: genId("m_"), role: "assistant", content, at: new Date().toISOString(), streaming: false,
    demo: false, remoteModel: false, skillsUsed: [],
    model: info ? info.model.label : model,
  };
  if (thinking) asst.reasoning = thinking;
  if (toolCalls.length) asst.tools = toolCalls;
  if (inTok != null) asst.inputTokens = inTok;
  if (outTok != null) asst.tokens = outTok;
  if (inTok != null || outTok != null) {
    asst.contextUsed = (inTok || 0) + (outTok || 0);
    asst.usageSource = "reported";
    if (info && info.model.context) asst.contextMax = info.model.context;
  }
  const dur = Date.now() - t0;
  if (dur > 0) {
    asst.durationMs = dur;
    if (ttft) asst.ttftMs = ttft - t0;
    if (outTok && ttft) asst.tps = Math.round((outTok / Math.max(0.2, (Date.now() - ttft) / 1000)) * 10) / 10;
  }
  c.messages.push(asst);
  c.tokensIn = (c.tokensIn || 0) + (inTok || 0);
  c.tokensOut = (c.tokensOut || 0) + (outTok || 0);
  if (!content && !thinking && !errText) b.innerHTML = '<span class="muted">（无输出）</span>';
  await saveSession(c);
  if (session !== c) session = c; // keep the UI pointing at the chat we just wrote
  renderChat();
  updateCtx();
  loadChats();
}

// ---------------- scrolling: inner pane vs. whole page ----------------
// Desktop scrolls the chat inside #chatScroll; on phones the document itself
// scrolls (see the mobile media query in app.css) so the system
// long-screenshot can stitch the whole conversation. These helpers work with
// whichever scroller is active.
const innerScrolling = () => chatScroll.scrollHeight > chatScroll.clientHeight + 4;
function scrollInfo() {
  if (innerScrolling()) {
    return { top: chatScroll.scrollTop, max: chatScroll.scrollHeight - chatScroll.clientHeight };
  }
  const de = document.documentElement;
  return { top: window.scrollY || de.scrollTop, max: de.scrollHeight - window.innerHeight };
}
function scrollBottomNow() {
  const i = scrollInfo();
  if (i.max <= 0) return;
  if (innerScrolling()) chatScroll.scrollTop = i.max;
  else window.scrollTo(0, i.max);
}

// Content that arrives late — image decodes, collapsed thinking blocks
// expanding, lazily loaded history — grows the scroll height after a pin,
// stranding a following view mid-conversation ("drift"). Re-pin whenever the
// content box resizes while follow is armed; a disarmed view is left alone.
// userNavAt: while the user is actively scrolling/dragging (phones scroll the
// whole document, and a re-pin landing mid-gesture rubber-bands against the
// finger until the view feels frozen at the bottom), defer the re-pin instead
// of fighting the gesture.
let userNavAt = 0;
if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(() => {
    if (followBottom && Date.now() - userNavAt > 1200) scrollBottomNow();
  }).observe(chatEl);
}

// ---------------- scroll fabs (top / bottom) + stick-to-bottom ----------------
// ChatGPT-style pair: "back to top" appears once scrolled away from the top,
// "back to bottom" appears while not near the bottom. Following new output is
// intent-based with a hysteresis band: landing near the bottom re-arms the
// follow; a deliberate upward scroll (accumulated > 60px while away from the
// bottom) disarms it, so streaming follows fresh answers without yanking a
// view that is reading older content.
const btnTop = $("btnTop");
const btnBottom = $("btnBottom");
let followBottom = true;
if (EXPORT_ID) followBottom = false;
let lastScrollTop = 0;
let upAccum = 0;
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const fabScrollTo = (top) => {
  const behavior = reduceMotion.matches ? "auto" : "smooth";
  if (innerScrolling()) chatScroll.scrollTo({ top, behavior });
  else window.scrollTo({ top, behavior });
};
function updateFabs() {
  const i = scrollInfo();
  const gapBottom = i.max - i.top;
  const intro = chatEl.querySelector(".chat-intro") != null;
  if (gapBottom < 90) { followBottom = true; upAccum = 0; }
  else {
    const dy = lastScrollTop - i.top; // >0: moved up, i.e. reading backwards
    if (dy > 4) { upAccum += dy; userNavAt = Date.now(); }
    else if (dy < -4) upAccum = 0;
    if (upAccum > 60) followBottom = false;
  }
  lastScrollTop = i.top;
  btnBottom.hidden = intro || gapBottom < 90;
  btnTop.hidden = intro || i.top < 400;
}
chatScroll.addEventListener("scroll", updateFabs);
window.addEventListener("scroll", updateFabs, { passive: true });
btnTop.onclick = () => { followBottom = false; upAccum = 999; fabScrollTo(0); };
btnBottom.onclick = () => { followBottom = true; upAccum = 0; userNavAt = 0; fabScrollTo(scrollInfo().max); };

// Touch intent (phones): the finger is the clearest signal, stronger than the
// wheel hysteresis above — inside the 90px re-arm band every late content
// re-pin resets the climb and the view feels frozen at the bottom. Pulling
// the page down = reading older content: disarm follow immediately. Any
// deliberate drag (>20px) stamps userNavAt so ResizeObserver / live-sync
// re-pins defer instead of rubber-banding against the gesture.
let touchY0 = null, touchAccum = 0;
chatEl.addEventListener("touchstart", (e) => {
  if (!e.touches.length) return;
  touchY0 = e.touches[0].clientY; touchAccum = 0;
}, { passive: true });
chatEl.addEventListener("touchmove", (e) => {
  if (touchY0 == null || !e.touches.length) return;
  const dy = touchY0 - e.touches[0].clientY; // >0: finger moved up
  touchY0 = e.touches[0].clientY;
  touchAccum += dy;
  if (Math.abs(touchAccum) <= 20) return;
  userNavAt = Date.now();
  if (touchAccum < 0) { followBottom = false; upAccum = 999; } // pulled down
  touchAccum = 0;
}, { passive: true });
const touchNavReset = () => { touchY0 = null; touchAccum = 0; };
chatEl.addEventListener("touchend", touchNavReset, { passive: true });
chatEl.addEventListener("touchcancel", touchNavReset, { passive: true });


// ---------------- qr modal ----------------
$("btnQr").onclick = () => {
  try {
  const host = serverMeta.ips.length ? serverMeta.ips[0] : location.hostname;
  const base = serverMeta.ips.length ? `http://${host}:${serverMeta.port}` : location.origin;
  $("qrUrl").textContent = base + "/";
  $("qrImg").src = "/qr.svg?url=" + encodeURIComponent(base + "/");
  const tls = serverMeta.tlsPort ? `https://${host}:${serverMeta.tlsPort}` : "";
  $("qrTlsWrap").hidden = !tls;
  if (tls) {
    $("qrUrlTls").textContent = tls + "/";
    $("qrImgTls").src = "/qr.svg?url=" + encodeURIComponent(tls + "/");
  }
  $("qrModal").hidden = false;
  } catch (e) { toast("QR error: " + (e && e.message || e)); }
};
$("btnQrClose").onclick = () => { $("qrModal").hidden = true; };
$("qrModal").onclick = (e) => { if (e.target === $("qrModal")) $("qrModal").hidden = true; };

// ---------------- PWA install button ----------------
// Preferred path: Chrome fires beforeinstallprompt when the site looks
// installable; keep the event and let the button trigger the native prompt.
// Many phone browsers (and first visits) never fire it, so on phone-width
// layouts the button is always visible (unless already installed) and a tap
// without an event falls back to a short "where is the menu item" toast.
let installEvt = null;
const btnInstall = $("btnInstall");
function installBtnRefresh() {
  const standalone = matchMedia("(display-mode: standalone)").matches
    || matchMedia("(display-mode: minimal-ui)").matches;
  btnInstall.hidden = standalone ? true : !(installEvt || innerWidth <= 899);
}
addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installEvt = e;
  btnInstall.hidden = false;
});
addEventListener("appinstalled", () => {
  installEvt = null;
  btnInstall.hidden = true;
});
addEventListener("resize", installBtnRefresh);
installBtnRefresh();
btnInstall.onclick = async () => {
  if (installEvt) {
    try { await installEvt.prompt(); } catch { }
    installEvt = null;
    btnInstall.hidden = true;
    return;
  }
  toast("浏览器菜单 →「添加到手机 / 安装应用」（Edge）、「添加到主屏幕」（Chrome）。");
};

// ---------------- live sync with the desktop app ----------------
// The host broadcasts `chats` events whenever any window saves or deletes.
function connectEvents() {
  let es;
  try { es = new EventSource("/api/events"); } catch { setTimeout(connectEvents, 5000); return; }
  es.addEventListener("chats", (e) => {
    let d = {}; try { d = JSON.parse(e.data || "{}"); } catch { }
    loadChats();
    if (d.id && d.id === curId && !sending) openChat(d.id, true);
  });
  es.onerror = () => { try { es.close(); } catch { } setTimeout(connectEvents, 5000); };
}

// ---------------- export: long image / PDF for sharing ----------------
// The phone shares a conversation by opening the server-rendered raster in a
// tab (see exportOpen / exportCapture). The tab is opened synchronously so
// iOS Safari does not block the popup, then swapped for the blob on arrival.
let exporting = false;
// Per-answer share: `msg` is the message object whose reply gets rasterized;
// its index is resolved on click so the closure stays valid across re-renders.
function exportOpen(fmt, msg) {
  if (!curId) { toast("先打开一个会话再导出。"); return; }
  if (exporting) { toast("正在导出中，请稍候…"); return; }
  const idx = (session && msg) ? session.messages.indexOf(msg) : -1;
  const single = idx >= 0;
  exporting = true;
  const w = window.open("", "_blank");
  if (w) {
    try {
      w.document.write('<p style="font:14px/1.7 system-ui;color:#666;padding:32px;text-align:center">正在生成' +
        (fmt === "png" ? (single ? "该回答长图" : "整页长图") : " PDF") + '，请稍候…</p>');
    } catch { }
  }
  toast(fmt === "png" ? (single ? "正在生成该回答长图…" : "正在生成整页长图…") : "正在生成 PDF…");
  const u = `/export.${fmt}?id=${encodeURIComponent(curId)}${single ? "&msg=" + idx : ""}`;
  fetch(u).then(async (r) => {
    if (!r.ok) { const j = await r.json().catch(() => null); throw new Error((j && j.error) || ("HTTP " + r.status)); }
    const b = await r.blob();
    const o = URL.createObjectURL(b);
    if (w) w.location.replace(o);
    setTimeout(() => URL.revokeObjectURL(o), 120000);
  }).catch((e) => {
    toast("导出失败：" + ((e && e.message) || e));
    if (w) { try { w.close(); } catch { } }
  }).finally(() => { exporting = false; });
}

// ---------------- init ----------------
(function init() {
  applyTheme();
  loadSettings();
  renderConvList();
  renderChat();
  loadChats();
  loadBackends();
  connectEvents();
  setConvDrawer(false);
  if (EXPORT_ID) openChat(EXPORT_ID).catch(() => { });
})();
