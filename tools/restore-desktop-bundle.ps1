# restore-desktop-bundle.ps1
# 桌面端卡死/白屏/异常时的 bundle 应急恢复命令。
# desktop 的 UI 全部在 F:\Strata\host\dist\assets\index-*.js 里；我们打过补丁（图片回退、回复外置），
# 万一补丁或新版本导致界面卡死，用本脚本回滚到备份版本。
#
# 备份命名约定（与本目录共存）：
#   index-XXX.js                现行文件
#   index-XXX.js.reply-fix.bak  打「回复外置」补丁前的版本（= 仅含图片回退补丁）
#   index-XXX.js.bak            最早的原始版本（无任何补丁）
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File restore-desktop-bundle.ps1 -List      # 查看版本
#   powershell -ExecutionPolicy Bypass -File restore-desktop-bundle.ps1            # 恢复到「回复补丁前」版本（默认）
#   powershell -ExecutionPolicy Bypass -File restore-desktop-bundle.ps1 -To original   # 恢复到无补丁原始版
#   powershell -ExecutionPolicy Bypass -File restore-desktop-bundle.ps1 -To replyfix   # 恢复到仅图片补丁版
#
# 恢复前会把现行文件另存为 index-XXX.js.broken-<时间戳>.js 留证；恢复后自动做语法校验。
# 恢复后需强制刷新桌面窗口（Ctrl+Shift+R）或重启 Strata desktop（bundle 有 1 小时 HTTP 缓存，
# 重启后若仍旧屏请先 Ctrl+Shift+R）。

param(
    [ValidateSet('List', 'original', 'replyfix')]
    [string]$To = 'replyfix',
    [switch]$List,
    [string]$Dist = 'F:\Strata\host\dist'
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$dist = $Dist
$node = 'F:\Strata\node\node.exe'
$idx  = Join-Path $dist 'index.html'
if (-not (Test-Path $idx)) { Write-Host "ABORT: $idx not found"; exit 1 }

$html = [IO.File]::ReadAllText($idx)
$m = [regex]::Match($html, 'assets/(index-[A-Za-z0-9_-]+\.js)')
if (-not $m.Success) { Write-Host 'ABORT: cannot find bundle name in index.html'; exit 1 }
$base = $m.Groups[1].Value
$bundle = Join-Path $dist ("assets\" + $base)
Write-Host "current bundle: $base"

if (-not (Test-Path $bundle)) {
    Write-Host "ABORT: current bundle file missing: $bundle"
    exit 1
}

# 收集同 bundle 名的所有备份
$all = Get-ChildItem (Join-Path $dist 'assets') -Filter "$base.*" | Sort-Object LastWriteTime
$map = @{}
foreach ($f in $all) { $map[$f.Name] = $f }

function Show-List {
    Write-Host ''
    Write-Host '可用版本：'
    $cur = $map["$base"]
    Write-Host ("  [现行]      {0}  {1,8:N0} B  {2}" -f $cur.Name, $cur.Length, $cur.LastWriteTime)
    if ($map["$base.reply-fix.bak"]) {
        $f = $map["$base.reply-fix.bak"]
        Write-Host ("  [replyfix]   {0}  {1,8:N0} B  {2}   <- 仅图片补丁，回复补丁前（默认恢复目标）" -f $f.Name, $f.Length, $f.LastWriteTime)
    }
    if ($map["$base.bak"]) {
        $f = $map["$base.bak"]
        Write-Host ("  [original]   {0}  {1,8:N0} B  {2}   <- 无补丁原始版" -f $f.Name, $f.Length, $f.LastWriteTime)
    }
    $all | Where-Object { $_.Name -like "$base.broken-*" } | ForEach-Object {
        Write-Host ("  [broken]     {0}  {1,8:N0} B  {2}   <- 恢复时留证的故障版本" -f $_.Name, $_.Length, $_.LastWriteTime)
    }
    Write-Host ''
}

if ($List) { Show-List; exit 0 }

# 选定恢复源
$srcName = switch ($To) {
    'original' { "$base.bak" }
    'replyfix' { "$base.reply-fix.bak" }
}
if (-not $map[$srcName]) {
    Write-Host "ABORT: backup not found: $srcName"
    Write-Host 'desktop 升级可能换了 bundle 名并清掉了旧备份。若因升级导致异常，请改跑 repatch-desktop-photos.ps1 重打补丁，而不是回滚。'
    Show-List
    exit 2
}
$src = $map[$srcName].FullName

# 语法校验恢复源（node --check 按 ES module 检查）
if (Test-Path $node) {
    $tmp = Join-Path $env:TEMP ("restore-check-" + [guid]::NewGuid().ToString('N') + '.mjs')
    Copy-Item $src $tmp -Force
    & $node --check $tmp 2>$null
    $rc = $LASTEXITCODE
    Remove-Item $tmp -Force
    if ($rc -ne 0) { Write-Host "ABORT: backup $srcName fails syntax check - refusing to restore"; exit 3 }
    Write-Host "syntax check ok: $srcName"
} else {
    Write-Host "WARN: node not found at $node - skipping syntax check"
}

# 留证：现行文件另存为 .broken-<时间戳>
if ((Get-FileHash $bundle).Hash -ne (Get-FileHash $src).Hash) {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $evid = "$bundle.broken-$stamp"
    Copy-Item $bundle $evid
    Write-Host "current bundle saved for evidence: $evid"
} else {
    Write-Host 'current bundle already identical to restore source'
}

Copy-Item $src $bundle -Force
$after = (Get-Item $bundle).Length
Write-Host "restored: $bundle  ($after bytes, from $srcName)"
Write-Host ''
Write-Host '下一步：重启 Strata desktop；仍旧屏就在窗口里按 Ctrl+Shift+R 强制刷新。'
Write-Host '若回滚后恢复正常，说明补丁有问题——恢复现场用 .reply-fix.bak/.bak 之外的 .broken-* 文件对照排查。'