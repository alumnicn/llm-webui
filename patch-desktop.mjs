// Re-apply the 7 desktop bundle patches (images/svg/photos) to a stock bundle.
// Usage: node patch-desktop.mjs <stock.js> <out.js>
// Each anchor must match exactly once, else the script aborts without writing.
import fs from 'node:fs';
const [src, dst] = process.argv.slice(2);
if (!src || !dst) { console.error('usage: node patch-desktop.mjs <stock.js> <out.js>'); process.exit(1); }
let s = fs.readFileSync(src, 'utf8');
const P = [];
// a) data: URLs with svg+xml recognized as images
P.push([String.raw`const S2=/^data:image\/(?:png|jpe?g|webp|gif);base64,`,
        String.raw`const S2=/^data:image\/(?:png|jpe?g|webp|gif|svg\+xml);base64,`]);
// b1) remote https image links (ext or /gen/) classified as img instead of link
P.push([`/^https?:\\/\\//i.test(i)?{kind:"link",href:i}:`,
        `/^https?:\\/\\//i.test(i)?(/\\.(png|jpe?g|webp|gif|svg)(?:[?#]|$)/i.test(i)||/\\/gen\\//.test(i)?{kind:"img",src:i}:{kind:"link",href:i}):`]);
// b2) relative /gen/ paths served by the webui server (fixed port 18000)
P.push([`:a?{kind:"img",src:Kw(a,i)}:{kind:"text"}`,
        `:i.startsWith("/gen/")?{kind:"img",src:"http://127.0.0.1:18000"+i}:a?{kind:"img",src:Kw(a,i)}:{kind:"text"}`]);
// c) img onError fallback to webui /imgproxy (loop-guarded via dataset flag)
P.push([`o.jsx("img",{src:y.src,alt:m[1],className:"md-image",loading:"lazy",referrerPolicy:"no-referrer"},f)`,
        `o.jsx("img",{src:y.src,alt:m[1],className:"md-image",loading:"lazy",referrerPolicy:"no-referrer",onError:e=>{const g=e.currentTarget;g.dataset.ip||(g.dataset.ip="1",g.src="http://127.0.0.1:18000/imgproxy?url="+encodeURIComponent(y.src))}},f)`]);
// f) ![alt](url): promote link results to img (mobile semantics: ! means image)
P.push([`y.kind==="link"?o.jsx("a",{href:y.href,target:"_blank",rel:"noreferrer",onClick:v=>{a&&(v.preventDefault(),a(y.href))},children:m[1]||y.href},f)`,
        `y.kind==="link"?o.jsx("img",{src:y.href,alt:m[1],className:"md-image",loading:"lazy",referrerPolicy:"no-referrer",onError:e=>{const g=e.currentTarget;g.dataset.ip||(g.dataset.ip="1",g.src="http://127.0.0.1:18000/imgproxy?url="+encodeURIComponent(g.src))}},f)`]);
// d) svg/xml fences render inline sanitized svg instead of a code block
P.push([`U=r&&u?Zp(r,K,X):null;g.push(o.jsx(R2,{language:K,code:X,lineCount:z.length,preview:U,onPreview:u,onClosePreview:f},T));continue`,
        `U=r&&u?Zp(r,K,X):null;if(/(^|\\s)(svg|xml)(\\s|$)/i.test(K)&&X.includes("<svg"))g.push(o.jsx("div",{className:"md-svg",dangerouslySetInnerHTML:{__html:__ssvg(X)}},T));else g.push(o.jsx(R2,{language:K,code:X,lineCount:z.length,preview:U,onPreview:u,onClosePreview:f},T));continue`]);
// e) inject __ssvg sanitizer before the markdown renderer component
P.push([`const Ux=w.memo(`,
        `function __ssvg(s){return String(s).replace(/<script[\\s\\S]*?<\\/script>/gi,"").replace(/\\son\\w+\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]+)/gi,"").replace(/<svg/gi,'<svg xmlns="http://www.w3.org/2000/svg" style="max-width:100%;height:auto"')}const Ux=w.memo(`]);
// g) IndexedDB miss: fetch bytes from host upload library instead of throwing
P.push([`if(a.close(),!i)throw new Error(\`\${t.name} is no longer in browser storage. Attach it again.\`);return new Promise((r,u)=>{const f=new FileReader;f.onload=()=>r({name:t.name,url:String(f.result)}),f.onerror=()=>u(new Error("Could not read this picture.")),f.readAsDataURL(i)}`,
        `if(a.close(),!i){const h=await fetch("/api/chat/upload/"+encodeURIComponent(t.id));if(!h.ok)throw new Error(\`\${t.name} is no longer in browser storage. Attach it again.\`);i=await h.blob()}return new Promise((r,u)=>{const f=new FileReader;f.onload=()=>r({name:t.name,url:String(f.result)}),f.onerror=()=>u(new Error("Could not read this picture.")),f.readAsDataURL(i)}`]);
let bad = 0;
for (const [i, [o, n]] of P.entries()) {
  const c = s.split(o).length - 1;
  if (c !== 1) { console.error(`anchor ${i} matched ${c} times (want 1): ${o.slice(0, 70)}`); bad = 1; }
  else s = s.replace(o, n);
}
if (bad) process.exit(1);
fs.writeFileSync(dst, s);
console.log('patched ok ->', dst, s.length, 'bytes');