# repatch-desktop-photos.ps1
# desktop 每次升级会整包替换 dist\assets\index-*.js，把手工补丁冲掉。本脚本从 dist\index.html
# 找到现行 bundle，缺哪段补丁就自动重打哪段。升级 desktop 后跑一遍即可。
#
# 补丁 1「跨设备图片回退」（2026-12-19 首打）：
#   IndexedDB miss -> fetch("/api/chat/upload/"+encodeURIComponent(id)) 取 host 上的图片本体。
# 补丁 3「渲染路径图片回退」（2027-01-02 首打）：
#   补丁 1 只修了发送/历史路径的 xz()；聊天界面渲染组件用的是 xp()（纯 IndexedDB），
#   移动端上传的图片在桌面端 IndexedDB 里没有，一直显示「重试加载」。给 xp() 补同款回退。
# 补丁 2「回复正文默认外置」（2027-01-01 首打）：
#   新版把 assistant 消息的 text block 全塞进默认折叠的 stage-card（「已完成 N 项」），
#   正文只有在展开折叠条后才可见。补丁让所有 kind==="text" 的 block 渲染在折叠卡外，
#   卡内只留 group（文件改动/工作项），恢复旧版「回复始终可见」的体验。
# 补丁 4「回复完成不自动开面板」（2027-01-02 首打）：
#   回复流结束后 bundle 会 Kt(ut,!0) 自动打开右侧面板展示第一个 artifact（乱开图片），
#   改为只把文件追加进列表（文件按钮出角标），由用户手动点开。
# 补丁 5「关闭末标签整栏收起」（2027-01-02 首打）：
#   关闭预览标签后面板回退到 Files 伪标签、难以收起；改为最后一个预览标签被关时
#   面板整体收起（de(null)）并把焦点还给输入框。
# 补丁 6「远程图片内联显示」（2027-01-02 首打）：
#   bundle 的 zQ() 把 markdown 图片 URL 里的 https?:// 外链归类为 link，
#   远程图片（web 搜索配图等）只渲染成文字链接；移动端渲染规则放行外链所以能看到。
#   改为外链同样输出 <img>（loading=lazy + referrerPolicy=no-referrer 已有）。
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

function Try-Patch([string]$name, [string]$text, [string]$marker, [array]$pairs) {
    if ($text.Contains($marker)) { Write-Host "${name}: already patched"; return $text }
    $ok = $true
    foreach ($p in $pairs) {
        $c = ([regex]::Matches($text, [regex]::Escape($p[0]))).Count
        if ($c -ne 1) {
            Write-Host "${name}: ABORT - anchor pattern changed in this bundle version (count=$c). Bundle internals differ - needs manual review."
            $script:abort = $true
            return $text
        }
        $text = $text.Replace($p[0], $p[1])
    }
    Write-Host "${name}: applied"
    $script:patched += $name
    return $text
}

# ---- 补丁 1：跨设备图片回退 ----
# 现行版本（2027-01 bundle 起）的两处锚点：
# 1) 显示函数里把 const 结果变量改成 let（供回退赋值）
# 2) IndexedDB miss 的 throw 改为 fetch host 上传接口兜底
$photoPairs = @(
    ,@('async function xz(e){const t=await bp(),s=await new Promise',
       'async function xz(e){const t=await bp();let s=await new Promise'),
    ,@('if(t.close(),!s)throw new Error(`${e.name} is no longer in browser storage. Attach it again.`);return new Promise((i,o)=>{const c=new FileReader',
       'if(t.close(),!s){const h=await fetch("/api/chat/upload/"+encodeURIComponent(e.id));if(!h.ok)throw new Error(`${e.name} is no longer in browser storage. Attach it again.`);s=await h.blob()}return new Promise((i,o)=>{const c=new FileReader')
)
$t = Try-Patch 'photos-fallback' $t '"/api/chat/upload/"+encodeURIComponent(' $photoPairs

# ---- 补丁 3：渲染路径（xp）图片回退 ----
# xp() 是聊天界面渲染组件的取图函数；IndexedDB miss 时同样回退 host 上传接口。
$xpPairs = @(
    ,@('if(t.close(),!s)throw new Error(`${e.name} is no longer in browser storage. Attach it again.`);return s}',
       'if(t.close(),!s){const h=await fetch("/api/chat/upload/"+encodeURIComponent(e.id));if(!h.ok)throw new Error(`${e.name} is no longer in browser storage. Attach it again.`);return await h.blob()}return s}')
)
$t = Try-Patch 'photo-render-fallback' $t 'return await h.blob()}return s}' $xpPairs

# ---- 补丁 2：回复正文默认外置 ----
# 三处锚点（stage-card 存在时的 block 分配与渲染）：
# 1) Ae（卡内 children 的 blocks）过滤掉 text block
# 2) Qt（是否渲染 st-bubble）改为「存在任一 text block」
# 3) 卡外渲染改为输出全部 text block（原来只输出最后一个 block）
$replyPairs = @(
    ,@('Ae=we&&ue?Je>=0?k.blocks.slice(0,Je):k.blocks:[]',
       'Ae=we&&ue?(Je>=0?k.blocks.slice(0,Je):k.blocks).filter(StrataIsText=>StrataIsText.kind!=="text"):[]'),
    ,@('Qt=ue&&!oe&&!k.timeSkipId&&(we?Je>=0:et.length>0)',
       'Qt=ue&&!oe&&!k.timeSkipId&&(we?k.blocks.some(StrataHasText=>StrataHasText.kind==="text"):et.length>0)'),
    ,@('ue&&!oe&&!k.timeSkipId&&(we?Je>=0?St(k.blocks[Je],Je):null:et.map(St))',
       'ue&&!oe&&!k.timeSkipId&&(we?k.blocks.map((StrataB,StrataI)=>StrataB.kind==="text"?St(StrataB,StrataI):null):et.map(St))')
)
$t = Try-Patch 'reply-visibility' $t 'StrataIsText' $replyPairs

# ---- 补丁 4：回复完成不自动打开面板 ----
$noAutoPairs = @(
    ,@('const te=ut=>{V.active.current?Ue(nt=>Py(nt,[ut],b.closedPreviews)):Kt(ut,!0)}',
       'const te=ut=>{Ue(nt=>Py(nt,[ut],b?.closedPreviews))/*StrataNoAutoOpen*/}')
)
$t = Try-Patch 'no-auto-open' $t 'StrataNoAutoOpen' $noAutoPairs

# ---- 补丁 5：关闭最后一个预览标签时整栏收起 ----
$collapsePairs = @(
    ,@('const Ge=G===Fn?Fn:te.selected;de(Ge),Wh(b?.id,B,!0,Ge),!te.items.length&&Ge!==Fn&&(P(!1),requestAnimationFrame(()=>Ts.current?.focus()))',
       'const Ge=!te.items.length?null:(G===Fn?Fn:te.selected);de(Ge),Wh(b?.id,B,!0,Ge),Ge===null&&(P(!1),requestAnimationFrame(()=>Ts.current?.focus()))/*StrataCloseCollapse*/')
)
$t = Try-Patch 'close-last-tab-collapses' $t 'StrataCloseCollapse' $collapsePairs

# ---- 补丁 6：远程图片内联显示 ----
$remoteImgPairs = @(
    ,@('/^https?:\/\//i.test(s)?{kind:"link",href:s}',
       '/^https?:\/\//i.test(s)?{kind:"img",src:s}/*StrataRemoteImg*/')
)
$t = Try-Patch 'remote-image-inline' $t 'StrataRemoteImg' $remoteImgPairs

if ($abort) { exit 2 }
if ($patched.Count -eq 0) { Write-Host 'nothing to do'; exit 0 }

Copy-Item $bundle "$bundle.bak" -Force
[IO.File]::WriteAllText($bundle, $t)
Write-Host "patched: $bundle (backup at $bundle.bak)"
Write-Host 'reload the desktop window (Ctrl+Shift+R) or restart the app to pick up the new bundle'