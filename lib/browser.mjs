// ---------------- built-in browser scraping ----------------
// When a plain fetch comes back blocked, empty or script-only, render the page in
// the same installed Chrome/Edge the desktop's built-in browser uses: launch it
// off-screen headed Chrome, talk raw CDP over the DevToolsActivePort websocket, wait for the page
// to settle, and return the rendered innerText. Zero extra dependencies — Node
// >= 22 ships a global WebSocket. Same browser detection as the desktop host.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { FETCH_UA, sleep, withTimeout } from './util.mjs';

export async function findChromeExe() {
  try {
    const mod = await import(pathToFileURL('F:\\Strata\\host\\server\\agent\\browser-probe.mjs').href);
    const b = mod.findBrowser();
    if (b && b.found && b.path) return b.path;
  } catch { /* host bundle moved; fall back to fixed paths */ }
  const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
  for (const rel of ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe']) {
    for (const r of roots) { const p = path.join(r, rel); if (fs.existsSync(p)) return p; }
  }
  return null;
}

// Cloudflare's interstitial waits for a human click on the Turnstile checkbox. The
// widget is either inline in the page (a <label> next to the hidden
// cf-turnstile-response input) or inside a challenges.cloudflare.com iframe. Find
// it, click the checkbox, then wait for the real page to replace the challenge.
async function solveCloudflare(send, ctxByFrame) {
  const read = async (contextId, expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, ...(contextId ? { contextId } : {}) });
    const v = r.result && r.result.result && r.result.result.value;
    return v == null ? null : (typeof v === 'string' ? JSON.parse(v) : v);
  };
  let point = null;
  // 1. inline Turnstile widget: click the left edge of the widget box (the checkbox)
  for (let i = 0; i < 24 && !point; i++) {
    const v = await read(null, '(()=>{const w=document.querySelector(\'input[name="cf-turnstile-response"]\');if(!w)return null;let el=w;for(let k=0;k<5&&el.parentElement;k++){el=el.parentElement;const b=el.getBoundingClientRect();if(b.height>=30&&b.height<=140&&b.width>=100&&b.width<=420)return [b.x,b.y,b.width,b.height];}const b=w.getBoundingClientRect();return b.width>4?[b.x,b.y,b.width,b.height]:null;})()');
    if (v && v[2] > 20) point = [v[0] + Math.min(30, v[2] / 3), v[1] + v[3] / 2];
    else await sleep(500);
  }
  // 2. widget inside a Cloudflare iframe: click through the iframe's own context
  if (!point) {
    let rect = null;
    for (let i = 0; i < 24 && !rect; i++) {
      const v = await read(null, '(()=>{const f=document.querySelector(\'iframe[src*="challenges.cloudflare.com"]\');if(!f)return null;const b=f.getBoundingClientRect();return b.width>40&&b.height>20?[b.x,b.y,b.width,b.height]:null;})()');
      if (v) rect = v;
      else await sleep(500);
    }
    if (rect) {
      point = [rect[0] + 32, rect[1] + rect[3] / 2];
      for (const ctxId of ctxByFrame.values()) {
        const v = await read(ctxId, '(()=>{const el=document.querySelector("label, input[type=checkbox], .cb-x");if(!el)return null;const b=el.getBoundingClientRect();return b.width?[b.x,b.y,b.width,b.height]:null;})()');
        if (v) { point = [rect[0] + v[0] + 14, rect[1] + v[1] + v[3] / 2]; break; }
      }
    }
  }
  if (!point) return null;
  // Click, wait, and click once more if the first press did not take.
  for (let round = 0; round < 2; round++) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point[0], y: point[1] });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point[0], y: point[1], button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point[0], y: point[1], button: 'left', clickCount: 1 });
    for (let i = 0; i < 10; i++) {
      await sleep(1000);
      const o = await read(null, 'JSON.stringify({ title: document.title, url: location.href, text: (document.body && document.body.innerText) || "" })');
      if (o && String(o.text || '').trim().length > 200) return o;
    }
  }
  return null;
}

// Move the hidden (off-screen) window onto the visible desktop through the
// browser-level CDP endpoint. Cloudflare's managed challenge passes much more
// reliably once the window is genuinely visible, so this is the retry lever
// when an off-screen click failed to clear the interstitial.
async function bringWindowOnscreen(base, targetId) {
  const v = await (await fetch(base + '/json/version', { signal: AbortSignal.timeout(4000) })).json();
  if (!v.webSocketDebuggerUrl) return;
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error('browser ws error'));
    setTimeout(() => rej(new Error('browser ws timeout')), 5000);
  });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, res);
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('cdp timeout: ' + method)); } }, 5000);
  });
  try {
    const w = await send('Browser.getWindowForTarget', { targetId });
    const wid = w.result && w.result.windowId;
    if (wid != null) await send('Browser.setWindowBounds', { windowId: wid, bounds: { left: 120, top: 80, width: 1100, height: 780 } });
  } finally {
    try { ws.close(); } catch { }
  }
}

export async function browserScrape(url, capMs = 50000) {
  // Hard cap on the whole scrape. The caller (web_fetch) also races this
  // promise as a backstop; the deadline checks below let the loops exit early
  // so cleanup() kills the browser promptly instead of minutes later.
  const end = Date.now() + capMs;
  const exe = await findChromeExe();
  if (!exe) throw new Error('no installed Chrome/Edge found for browser scraping');
  // Cloudflare fingerprints headless Chrome and stalls its managed challenge, so the
  // default is a real (off-screen) headed browser, which passes. STRATA_WEBUI_
  // BROWSER_HEADLESS=1 forces the old headless mode.
  const headed = process.env.STRATA_WEBUI_BROWSER_HEADLESS !== '1';
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-webui-scan-'));
  const proc = spawn(exe, [
    headed ? '--window-position=-32000,-32000' : '--headless=new',
    '--remote-debugging-port=0', '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-extensions',
    '--no-sandbox', '--mute-audio', '--lang=zh-CN', '--window-size=1280,800',
    '--disable-blink-features=AutomationControlled',
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  const cleanup = () => {
    try { proc.kill(); } catch { }
    setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { } }, 3000);
  };
  try {
    // 1. wait for the DevTools port file, 2. find the page target, 3. CDP-read the DOM
    const portFile = path.join(profile, 'DevToolsActivePort');
    let base = null;
    for (let i = 0; i < 150 && !base; i++) {
      if (Date.now() > end) throw new Error('browser scrape timed out: browser startup');
      await sleep(200);
      try {
        const [port, pth] = fs.readFileSync(portFile, 'utf8').split(/\r?\n/);
        if (/^\d{2,5}$/.test(port ?? '') && pth) base = `http://127.0.0.1:${port}`;
      } catch { }
    }
    if (!base) throw new Error('browser did not open its debug port');
    let target = null;
    for (let i = 0; i < 80 && !target; i++) {
      if (Date.now() > end) throw new Error('browser scrape timed out: no page target');
      await sleep(300);
      try {
        const list = await (await fetch(base + '/json/list', { signal: AbortSignal.timeout(3000) })).json();
        target = (list || []).find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      } catch { }
    }
    if (!target) throw new Error('no page target in browser');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.onopen = res;
      ws.onerror = () => rej(new Error('devtools websocket error'));
      setTimeout(() => rej(new Error('devtools websocket timeout')), 10000);
    });
    let seq = 0;
    const pending = new Map();
    const ctxByFrame = new Map();
    ws.onmessage = ev => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
      if (m.method === 'Runtime.executionContextCreated' && m.params.context) {
        const a = m.params.context.auxData;
        if (a && a.frameId) ctxByFrame.set(a.frameId, m.params.context.id);
      }
    };
    const send = (method, params = {}, timeoutMs = 20000) => new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, res);
      ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('CDP timeout: ' + method)); } }, timeoutMs);
    });
    try {
      await send('Page.enable');
      await send('Runtime.enable');
      // Present a plain-Chrome user agent: headless=new still advertises
      // "HeadlessChrome", which is exactly what makes Cloudflare challenge us.
      await send('Network.enable');
      await send('Network.setUserAgentOverride', {
        userAgent: FETCH_UA,
        acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
        userAgentMetadata: {
          brands: [{ brand: 'Google Chrome', version: '131' }, { brand: 'Chromium', version: '131' }],
          fullVersion: '131.0.6778.205',
          platform: 'Windows',
          platformVersion: '15.0.0',
          architecture: 'x86',
          bitness: '64',
          model: '',
          wow64: false,
        },
      });
      await send('Page.navigate', { url });
      let ready = false;
      for (let i = 0; i < 60; i++) {
        if (Date.now() > end) throw new Error('browser scrape timed out: page load');
        const r = await send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
        if (r.result && r.result.result && r.result.result.value === 'complete') { ready = true; break; }
        await sleep(500);
      }
      if (!ready) throw new Error('page never finished loading');
      // Read the DOM, then keep re-reading for a while: slow SPAs hydrate late and
      // Cloudflare-style interstitials auto-resolve and redirect after a few seconds.
      let out = { title: '', url: url, text: '' };
      for (let i = 0; i < 9; i++) {
        if (Date.now() > end) break;
        if (i) await sleep(1500);
        const r = await send('Runtime.evaluate', {
          expression: 'JSON.stringify({ title: document.title, url: location.href, text: (document.body && document.body.innerText) || "" })',
          returnByValue: true,
        });
        out = JSON.parse((r.result && r.result.result && r.result.result.value) || '{}');
        if (String(out.text || '').trim().length > 200) break;
      }
      // Cloudflare interstitials never clear on their own in a fresh automated
      // profile: the Turnstile widget renders a checkbox nobody clicks. Click it
      // and wait for the real page to replace the challenge.
      if (String(out.text || '').trim().length <= 200) {
        let solved = await withTimeout(solveCloudflare(send, ctxByFrame), 15000, 'cloudflare solve timed out').catch(() => null);
        // Off-screen windows score lower with Cloudflare. If the click failed,
        // show the window on the visible desktop for a moment and retry once.
        if (!solved && headed) {
          await bringWindowOnscreen(base, target.id).catch(() => { });
          await sleep(2000);
          // A fresh load with the challenge cookies already set often rolls a
          // different (passing) Cloudflare outcome than the first, stalled one.
          await send('Page.navigate', { url }).catch(() => { });
          for (let i = 0; i < 20; i++) {
            if (Date.now() > end) break;
            await sleep(1000);
            const r = await send('Runtime.evaluate', {
              expression: 'JSON.stringify({ title: document.title, url: location.href, text: (document.body && document.body.innerText) || "" })',
              returnByValue: true,
            });
            const o = JSON.parse((r.result && r.result.result && r.result.result.value) || '{}');
            if (o && String(o.text || '').trim().length > 200) { solved = o; break; }
          }
          if (!solved) solved = await withTimeout(solveCloudflare(send, ctxByFrame), 15000, 'cloudflare solve timed out').catch(() => null);
        }
        if (solved) out = solved;
      }
      return { title: String(out.title || ''), url: String(out.url || url), text: String(out.text || '') };
    } finally {
      try { ws.close(); } catch { }
    }
  } finally {
    cleanup();
  }
}