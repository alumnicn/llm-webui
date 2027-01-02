# desktop-rollback.ps1 -- switch the Strata desktop UI bundle between stock and patched.
# Only rewrites dist/index.html (which bundle to load); engine, chats, uploads untouched.
# NOTE: the desktop app re-extracts stock dist on every launch, so run this AFTER
# launching the desktop if you want the non-stock bundle; it applies on next restart.
# Usage:
#   powershell -File desktop-rollback.ps1          # status + list bundles
#   powershell -File desktop-rollback.ps1 -Off     # stock bundle (default)
#   powershell -File desktop-rollback.ps1 -On      # patched bundle (images/svg)
#   override names: -OffName index-XXX.js -OnName index-YYY.js
param(
  [switch]$Off, [switch]$On,
  [string]$OffName = '', [string]$OnName = ''
)
$dist   = 'F:\Strata\host\dist'
$assets = Join-Path $dist 'assets'
$html   = Join-Path $dist 'index.html'
if (-not (Test-Path $html)) { Write-Host "index.html not found: $html"; exit 1 }
$cur = [regex]::Match((Get-Content $html -Raw -Encoding UTF8), 'assets/(index-[^"''\s]+\.js)').Groups[1].Value
Write-Host "current bundle : $cur"
if (-not $OffName) { $OffName = 'index-CBZdFICT.js' }
if (-not $OnName)  { $OnName  = 'index-CBZdFICT-patched.js' }
if ($Off -and $On) { Write-Host 'pick either -Off or -On, not both'; exit 1 }
if (-not $Off -and -not $On) {
  Get-ChildItem $assets -Filter 'index-*.js*' | ForEach-Object { Write-Host ("  {0}  {1} bytes" -f $_.Name, $_.Length) }
  exit 0
}
$target = if ($Off) { $OffName } else { $OnName }
$tp = Join-Path $assets $target
if (-not (Test-Path $tp)) { Write-Host "target missing: $tp"; exit 1 }
$c  = Get-Content $html -Raw -Encoding UTF8
$c2 = [regex]::Replace($c, 'assets/index-[^"''\s]+\.js', "assets/$target")
if ($c2 -eq $c) { Write-Host 'index.html already points to target'; exit 0 }
[System.IO.File]::WriteAllText($html, $c2, [System.Text.UTF8Encoding]::new($false))
Write-Host "index.html now -> $target ; restart the Strata desktop to take effect."
