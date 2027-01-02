# repatch-desktop-photos.ps1
# desktop 每次升级会整包替换 dist\assets\index-*.js，把手工补丁冲掉。本脚本从 dist\index.html
# 找到现行 bundle，缺哪段补丁就自动重打哪段。升级 desktop 后跑一遍即可。
# 每个补丁支持多套锚点（新旧版本内部变量名不同），按顺序取第一套全部命中的。
#
# 补丁 1「跨设备图片回退」（2026-12-19 首打）：
#   IndexedDB miss -> fetch("/api/chat/upload/"+encodeURIComponent(id)) 取 host 上的图片本体。
# 补丁 2「回复正文默认外置」（2027-01-01 首打）：
#   旧版把 assistant 消息的 text block 全塞进默认折叠的 stage-card，正文只有展开才可见。
#   仅对旧 bundle 生效；2027-01 新版上游已原生实现 stage/answer 拆分（函数 pU），自动跳过。
# 补丁 3「渲染路径图片回退」（2027-01-02 首打）：
#   补丁 1 只修发送/历史路径；聊天界面渲染组件的取图函数纯 IndexedDB，
#   移动端上传的图片在桌面端显示「重试加载」。给它补同款回退。
# 补丁 4「回复完成不自动开面板」（2027-01-02 首打）：
#   回复流结束后自动打开右侧面板展示第一个 artifact（乱开图片），改为只入列（角标），用户手动点开。
# 补丁 5「关闭末标签整栏收起」（2027-01-02 首打）：
#   关闭预览标签后回退到 Files 伪标签难以收起；最后一个预览标签被关时面板整体收起。
# 补丁 6「远程图片内联显示」（2027-01-02 首打）：
#   markdown 图片 URL 的 https 外链被判成 link 只渲染文字链接；改为同样输出 <img>。
#
# 用法：powershell -ExecutionPolicy Bypass -File repatch-desktop-photos.ps1

$ErrorActionPreference = 'Stop'
$dist = 'F:\Strata\host\dist'
$idx  = Join-Path $dist 'index.html'
if (-not (Test-Path $idx)) { Write-Host "ABORT: $idx not found"; exit 1 }

$html = [IO.File]::ReadAllText($idx)
$m = [regex]::Match($html, 'assets/(index-[A-Za-z0-9_-]+\.js)')
if (-not $m.Success) { Write-Host 'ABORT: cannot find bundle name in index.html'; exit 1 }
$bundle = Join-Path $dist ("assets\" + $m.Groups[1].Value)
Write-Host "current bundle: $($m.Groups[1].Value)"

$t = [IO.File]::ReadAllText($bundle)
$patched = @()
$abort = $false

# 每个补丁给多套锚点（每套是一组 @{from;to}），取第一套全部锚点恰好命中 1 次的。
function Try-Patch([string]$name, [string]$text, [string]$marker, [array]$sets) {
    if ($text.Contains($marker)) { Write-Host "${name}: already patched"; return $text }
    foreach ($pairs in $sets) {
        $ok = $true
        foreach ($p in $pairs) {
            $c = ([regex]::Matches($text, [regex]::Escape($p.from))).Count
            if ($c -ne 1) { $ok = $false; break }
        }
        if ($ok) {
            foreach ($p in $pairs) { $text = $text.Replace($p.from, $p.to) }
            Write-Host "${name}: applied"
            $script:patched += $name
            return $text
        }
    }
    Write-Host "${name}: ABORT - no anchor set matched this bundle version. Bundle internals differ - needs manual review."
    $script:abort = $true
    return $text
}

# ---- 补丁 1：跨设备图片回退（发送/历史路径）----
# 旧版函数名 xz + bp()；新版（index-16xk9cre）函数名 sU + Ap()。
$xzThrowOld = 'if(t.close(),!s)throw new Error(`${e.name} is no longer in browser storage. Attach it again.`);return new Promise((i,o)=>{const c=new FileReader'
$xzThrowNew = 'if(t.close(),!s){const h=await fetch("/api/chat/upload/"+encodeURIComponent(e.id));if(!h.ok)throw new Error(`${e.name} is no longer in browser storage. Attach it again.`);s=await h.blob()}return new Promise((i,o)=>{const c=new FileReader'
$photoSetOld = @(
    @{ from = 'async function xz(e){const t=await bp(),s=await new Promise'; to = 'async function xz(e){const t=await bp();let s=await new Promise' }
    @{ from = $xzThrowOld; to = $xzThrowNew }
)
$photoSetNew = @(
    @{ from = 'async function sU(e){const t=await Ap(),s=await new Promise'; to = 'async function sU(e){const t=await Ap();let s=await new Promise' }
    @{ from = $xzThrowOld; to = $xzThrowNew }
)
$t = Try-Patch 'photos-fallback' $t '"/api/chat/upload/"+encodeURIComponent(' @($photoSetOld, $photoSetNew)

# ---- 补丁 3：渲染路径（xp）图片回退 ----
$xpSet = @(
    @{ from = 'if(t.close(),!s)throw new Error(`${e.name} is no longer in browser storage. Attach it again.`);return s}'
       to   = 'if(t.close(),!s){const h=await fetch("/api/chat/upload/"+encodeURIComponent(e.id));if(!h.ok)throw new Error(`${e.name} is no longer in browser storage. Attach it again.`);return await h.blob()}return s}' }
)
$t = Try-Patch 'photo-render-fallback' $t 'return await h.blob()}return s}' @($xpSet)

# ---- 补丁 2：回复正文默认外置（仅旧 bundle；新版上游原生实现 stage/answer 拆分）----
if ($t.Contains('function pU(e,t){const s=e.blocks')) {
    Write-Host 'reply-visibility: native in this bundle (stage/answer split), skip'
} else {
    $replySet = @(
        @{ from = 'Ae=we&&ue?Je>=0?k.blocks.slice(0,Je):k.blocks:[]'
           to   = 'Ae=we&&ue?(Je>=0?k.blocks.slice(0,Je):k.blocks).filter(StrataIsText=>StrataIsText.kind!=="text"):[]' }
        @{ from = 'Qt=ue&&!oe&&!k.timeSkipId&&(we?Je>=0:et.length>0)'
           to   = 'Qt=ue&&!oe&&!k.timeSkipId&&(we?k.blocks.some(StrataHasText=>StrataHasText.kind==="text"):et.length>0)' }
        @{ from = 'ue&&!oe&&!k.timeSkipId&&(we?Je>=0?St(k.blocks[Je],Je):null:et.map(St))'
           to   = 'ue&&!oe&&!k.timeSkipId&&(we?k.blocks.map((StrataB,StrataI)=>StrataB.kind==="text"?St(StrataB,StrataI):null):et.map(St))' }
    )
    $t = Try-Patch 'reply-visibility' $t 'StrataIsText' @($replySet)
}

# ---- 补丁 4：回复完成不自动打开面板 ----
# 旧版变量：te/ut/Ue/Py/b/Kt；新版：ue/pt/ot/rb/w/Ge。
$noAutoSetOld = @(
    @{ from = 'const te=ut=>{V.active.current?Ue(nt=>Py(nt,[ut],b.closedPreviews)):Kt(ut,!0)}'
       to   = 'const te=ut=>{Ue(nt=>Py(nt,[ut],b?.closedPreviews))/*StrataNoAutoOpen*/}' }
)
$noAutoSetNew = @(
    @{ from = 'const ue=pt=>{V.active.current?ot(ct=>rb(ct,[pt],w.closedPreviews)):Ge(pt,!0)}'
       to   = 'const ue=pt=>{ot(ct=>rb(ct,[pt],w?.closedPreviews))/*StrataNoAutoOpen*/}' }
)
$t = Try-Patch 'no-auto-open' $t 'StrataNoAutoOpen' @($noAutoSetOld, $noAutoSetNew)

# ---- 补丁 5：关闭最后一个预览标签时整栏收起 ----
# 旧版变量：G/Fn/te.selected/de/Wh/Ts；新版：lt/Kn/ue.selected/at/om/os。
$collapseSetOld = @(
    @{ from = 'const Ge=G===Fn?Fn:te.selected;de(Ge),Wh(b?.id,B,!0,Ge),!te.items.length&&Ge!==Fn&&(P(!1),requestAnimationFrame(()=>Ts.current?.focus()))'
       to   = 'const Ge=!te.items.length?null:(G===Fn?Fn:te.selected);de(Ge),Wh(b?.id,B,!0,Ge),Ge===null&&(P(!1),requestAnimationFrame(()=>Ts.current?.focus()))/*StrataCloseCollapse*/' }
)
$collapseSetNew = @(
    @{ from = 'const Le=lt===Kn?Kn:ue.selected;at(Le),om(w?.id,G,!0,Le),!ue.items.length&&Le!==Kn&&(fe(!1),requestAnimationFrame(()=>os.current?.focus()))'
       to   = 'const Le=!ue.items.length?null:(lt===Kn?Kn:ue.selected);at(Le),om(w?.id,G,!0,Le),Le===null&&(fe(!1),requestAnimationFrame(()=>os.current?.focus()))/*StrataCloseCollapse*/' }
)
$t = Try-Patch 'close-last-tab-collapses' $t 'StrataCloseCollapse' @($collapseSetOld, $collapseSetNew)

# ---- 补丁 6：远程图片内联显示 ----
$remoteImgSet = @(
    @{ from = '/^https?:\/\//i.test(s)?{kind:"link",href:s}'
       to   = '/^https?:\/\//i.test(s)?{kind:"img",src:s}/*StrataRemoteImg*/' }
)
$t = Try-Patch 'remote-image-inline' $t 'StrataRemoteImg' @($remoteImgSet)

if ($abort) { exit 2 }
if ($patched.Count -eq 0) { Write-Host 'nothing to do'; exit 0 }

Copy-Item $bundle "$bundle.bak" -Force
[IO.File]::WriteAllText($bundle, $t)
Write-Host "patched: $bundle (backup at $bundle.bak)"
Write-Host 'reload the desktop window (Ctrl+Shift+R) or restart the app to pick up the new bundle'