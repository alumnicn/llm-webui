// Regression suite for the markdown-lite renderer (md/esc/inline/svgBlock).
// The renderer lives inside public/app.js as plain functions; we extract the
// "markdown-lite" section verbatim and evaluate it here, so the tests always
// run against the real shipped code (no duplicated logic to drift).
//
// Run:  F:\Strata\node\node.exe test-render.mjs
// Exit code 1 = at least one failure.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appSrc = readFileSync(join(here, "public", "app.js"), "utf8");
const A = "// ---------------- markdown-lite ----------------";
const B = "// ---------------- chat rendering ----------------";
const i0 = appSrc.indexOf(A);
const i1 = appSrc.indexOf(B);
if (i0 < 0 || i1 < 0) {
  console.error("FAIL: section markers not found in public/app.js");
  process.exit(1);
}
const core = appSrc.slice(i0, i1);
const { md, esc, inline, svgBlock } = new Function(core + "\nreturn { md, esc, inline, svgBlock };")();

let pass = 0, fail = 0;
const failures = [];
function t(name, fn) {
  try { fn(); pass++; }
  catch (e) { fail++; failures.push(name + " — " + (e && e.message || e)); }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg || "assertion failed"); };
const has = (s, sub) => assert(typeof s === "string" && s.includes(sub), "expected output to contain " + JSON.stringify(String(sub).slice(0, 60)));
const lacks = (s, sub) => assert(!s.includes(sub), "expected output NOT to contain " + JSON.stringify(String(sub).slice(0, 60)));
const noNul = (s) => lacks(s, "\u0000");

const samples = []; // every md() output checked for sentinel leaks
const M = (s) => { const out = md(s); samples.push(out); return out; };

// ---------- esc() ----------
t("esc escapes & < >", () => {
  assert(esc("<a>&</a>") === "&lt;a&gt;&amp;&lt;/a&gt;", "esc output mismatch");
});
t("esc tolerates null/undefined (poison: saved tool results can miss fields)", () => {
  assert(esc(undefined) === "" && esc(null) === "", "esc must not throw on missing fields");
  assert(esc(0) === "0", "esc must keep falsy scalars");
});

// ---------- tool block poison samples ----------
// toolBlock lives in the chat-rendering section; extract just the two tool
// functions and evaluate them with a stub el() so DOM is not required.
const C = "function toolLabel";
const D = "const EMPTY_HTML";
const j0 = appSrc.indexOf(C), j1 = appSrc.indexOf(D);
if (j0 < 0 || j1 < 0) {
  console.error("FAIL: tool section markers not found in public/app.js");
  process.exit(1);
}
const stubEl = (tag, cls) => ({ tag, cls, innerHTML: "", children: [], append(c) { this.children.push(c); }, insertBefore() {} });
const { toolBlock } = new Function("el", "SEARCH_ICON", "CHEV", "esc",
  appSrc.slice(j0, j1) + "\nreturn { toolBlock, toolLabel };")(stubEl, "", "", esc);
t("tool result with url+snippet but no title renders url as label", () => {
  const t = {
    id: "x", name: "web_search", args: { query: "q" }, state: "done",
    results: [{ url: "https://e.example/x", snippet: "s" }],
  };
  const d = toolBlock(t);
  const body = d.children[0];
  has(body.innerHTML, "https://e.example/x");
  lacks(body.innerHTML, "undefined");
});

// ---------- prose that looks like markup ----------
t("<svg:foo> in prose stays escaped text", () => {
  const o = M("Use <svg:foo> in prose, not <svg>bar</svg>.");
  has(o, "&lt;svg:foo&gt;");
  lacks(o, "<svg:foo>");           // no garbage element with a colon tag
  has(o, 'class="svgwrap"');       // the real <svg>bar</svg> still renders
  has(o, "bar");
});
t("quoted regex /<svg>/ style prose survives", () => {
  const o = M("the regex /<svg[\\s>/]/ matches <svg x> but <b> stays element");
  has(o, "&lt;b&gt; stays element"); // md() escapes all prose HTML by design
  lacks(o, "<b>");
  has(o, "&lt;svg");               // prose svg mention escaped
});
t("unclosed <div> in prose is escaped, not parsed", () => {
  const o = M("a <div class=x> b");
  has(o, "&lt;div class=x&gt;");
});

// ---------- code fences ----------
t("code fence escapes tags and ampersands", () => {
  const o = M("```\n<tool_call> A & B </tool_call>\n```");
  has(o, "<pre><code>");
  has(o, "&lt;tool_call&gt;");
  has(o, "A &amp; B");
});
t("unclosed fence degrades gracefully", () => {
  const o = M("```js\nlet a = 1;");
  has(o, "let a = 1;");
  noNul(o);
});
t("consecutive empty fences do not crash", () => {
  const o = M("```\n```\n```");
  noNul(o);
});
t("fence language with tags stays inert", () => {
  const o = M("```html\n<div>&nbsp;</div>\n```");
  has(o, "&lt;div&gt;&amp;nbsp;&lt;/div&gt;");
  lacks(o, "<div>&nbsp;");
});

// ---------- svg / xml blocks ----------
t("bare <svg> renders inside svgwrap", () => {
  const o = M('<svg width="1" height="1"><circle r="1"/></svg>');
  has(o, 'class="svgwrap"');
  has(o, "<circle");
});
t("svg fence sanitizes script / on* / javascript:", () => {
  const o = M('```svg\n<svg><script>alert(1)</script><circle r="1" onclick="x"/><image href="javascript:alert(2)"/></svg>\n```');
  lacks(o, "<script");
  lacks(o, "onclick");
  lacks(o, "javascript:");
  has(o, 'class="svgwrap"');
});
t("xml fence without svg stays code", () => {
  const o = M('```xml\n<a href="x">t</a>\n```');
  has(o, "<pre><code>");
  has(o, "&lt;a href");
  lacks(o, "<svgwrap>");
});

// ---------- images ----------
t("image alt with quotes is escaped", () => {
  const o = M('![a"b](https://x.com/i.png)');
  has(o, 'alt="a&quot;b"');
  has(o, 'src="https://x.com/i.png"');
});
t("image url with quotes cannot break the attribute", () => {
  const o = M('![x](https://x.com/i"2.png)');
  has(o, 'src="https://x.com/i&quot;2.png"');
  // attribute must not terminate early: exactly one mdimg img tag
  assert((o.match(/<img class="mdimg"/g) || []).length === 1, "img tag count");
});
t("image with & in url is escaped", () => {
  const o = M("![x](https://x.com/i.png?a=1&b=2)");
  has(o, "a=1&amp;b=2");
});

// ---------- links ----------
t("bare URL autolinks", () => {
  const o = M("see https://ex.com/a");
  has(o, '<a href="https://ex.com/a"');
});
t("autolink strips trailing punctuation from href", () => {
  const o = M("see https://ex.com/a.");
  has(o, 'href="https://ex.com/a"');
  lacks(o, 'href="https://ex.com/a."');
  has(o, "</a>.");
});
t("markdown link is not double-linked", () => {
  const o = M("[text](https://ex.com/a)");
  assert((o.match(/<a /g) || []).length === 1, "expected exactly one anchor, got: " + o);
});
t("www URL autolinks with https prefix", () => {
  const o = M("go www.ex.com now");
  has(o, 'href="https://www.ex.com"');
});

// ---------- tables ----------
t("GFM table with alignment and escaped pipe", () => {
  const o = M("| a | b |\n|:-:|-:|\n| 1 | 2\\|3 |");
  has(o, "<table>");
  has(o, 'text-align:center');
  has(o, 'text-align:right');
  has(o, '<td style="text-align:center">1</td>');
  has(o, '<td style="text-align:right">2|3</td>');
});

// ---------- block elements ----------
t("heading, lists, hr", () => {
  const o = M("# T\n\n- a\n- b\n\n1. x\n2. y\n\n---");
  has(o, "<h1>T</h1>");
  has(o, "<ul>");
  has(o, "<li>a</li>");
  has(o, "<ol>");
  has(o, "<li>x</li>");
  has(o, "<hr>");
});
t("bold wrapping inline code", () => {
  const o = M("**a`b`**");
  has(o, "<b>a<code");
  has(o, "b</code></b>");
});
t("CJK italic boundary", () => {
  const o = M("*强调*。");
  has(o, "<i>强调</i>");
});

// ---------- sentinel / null hardening ----------
t("literal NUL bytes cannot collide with sentinels", () => {
  const o = M("x\u0000C0\u0000y");
  lacks(o, "undefined");
  noNul(o);
  has(o, "x");
});
t("null / undefined / numeric input do not crash", () => {
  assert(md(null) === "", "null");
  assert(md(undefined) === "", "undefined");
  has(M(123), "123");
});
t("no sample leaks a sentinel NUL", () => {
  for (const o of samples) assert(!o.includes("\u0000"), "sentinel leaked in: " + JSON.stringify(o.slice(0, 80)));
});

// ---------- real-history smoke: render every message of every saved chat ----------
{
  const chatsDir = join(process.env.USERPROFILE || "", ".strata", "data", "chats");
  let files = [];
  if (existsSync(chatsDir)) files = readdirSync(chatsDir).filter(f => f.endsWith(".json"));
  const msgText = (c) => typeof c === "string" ? c : Array.isArray(c) ? c.filter(p => p && p.type === "text").map(p => p.text).join("\n") : "";
  let n = 0, errs = 0;
  for (const f of files) {
    let j;
    try { j = JSON.parse(readFileSync(join(chatsDir, f), "utf8")); } catch { continue; }
    const msgs = (j.session && j.session.messages) || j.messages || [];
    for (const m of msgs) {
      const txt = msgText(m.content);
      if (!txt) continue;
      n++;
      try {
        const o = md(txt);
        if (o.includes("\u0000")) { errs++; console.error("NUL leak in " + f); }
      } catch (e) {
        errs++;
        console.error("md() threw on " + f + ": " + (e && e.message || e));
      }
      if (n >= 20000) break;
    }
    if (n >= 20000) break;
  }
  t("real-history smoke (" + n + " messages, " + files.length + " files)", () => {
    assert(n > 0, "no messages found to test");
    assert(errs === 0, errs + " message(s) failed");
  });
}

for (const f of failures) console.error("FAIL: " + f);
console.log((fail ? "失败 " : "通过 ") + (fail ? fail : pass) + " / " + (pass + fail) + (fail ? "（失败）" : " 全部通过"));
process.exit(fail ? 1 : 0);