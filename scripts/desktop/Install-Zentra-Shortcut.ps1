[CmdletBinding()]
param([string]$IconPath)
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$desktopRoot = [Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory)
$profileRoot = [IO.Path]::GetFullPath([Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)).TrimEnd('\')
if (-not $profileRoot -or -not [IO.Path]::GetFullPath($desktopRoot).StartsWith($profileRoot + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Masaüstü yolu beklenen kullanıcı profiliyle eşleşmiyor; kısayol oluşturulmadı.' }
$entry = Join-Path $PSScriptRoot 'Open-Zentra-Depo.ps1'
$manifest = Join-Path $repoRoot '.local\desktop-release.json'
if (-not (Test-Path -LiteralPath $entry -PathType Leaf) -or -not (Test-Path -LiteralPath $manifest -PathType Leaf)) { throw 'Önce doğrulanmış yerel depo teslim paketi kurulmalı.' }
$pwsh = (Get-Command pwsh -CommandType Application -ErrorAction Stop).Source
foreach ($file in @($entry,$manifest,$pwsh)) { if ($file.Contains('"')) { throw 'Beklenmeyen dosya yolu.' } }
$shortcutFile = Join-Path $desktopRoot 'Zentra Inventory Depo.lnk'
$shell = New-Object -ComObject WScript.Shell
$arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -File "' + $entry + '" -ManifestPath "' + $manifest + '"'
if (Test-Path -LiteralPath $shortcutFile) {
  $previous = $shell.CreateShortcut($shortcutFile)
  if ($previous.TargetPath -ne $pwsh -or $previous.Arguments -ne $arguments -or $previous.WorkingDirectory -ne $repoRoot) { throw 'Aynı adlı mevcut kısayol bu başlatıcıya ait değil; korunuyor.' }
}
$icon = Join-Path $env:SystemRoot 'System32\imageres.dll'
$iconLocation = $icon + ',184'
$release = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $IconPath -and $release.desktopIcon) { $IconPath = Join-Path $repoRoot ($release.desktopIcon.Replace('/','\')) }
if ($IconPath) {
  $IconPath = [IO.Path]::GetFullPath($IconPath)
  if (-not $IconPath.StartsWith(([IO.Path]::GetFullPath($repoRoot).TrimEnd('\')+'\'),[StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $IconPath -PathType Leaf)) { throw 'Logo simgesi proje içindeki doğrulanmış dosya olmalı.' }
  $relativeIcon = $IconPath.Substring(([IO.Path]::GetFullPath($repoRoot).TrimEnd('\')+'\').Length).Replace('\','/')
  $pinnedIcon = @($release.artifacts | Where-Object path -EQ $relativeIcon)
  if ($pinnedIcon.Count -ne 1 -or (Get-FileHash -LiteralPath $IconPath -Algorithm SHA256).Hash.ToLowerInvariant() -ne $pinnedIcon[0].sha256) { throw 'Logo simgesi teslim manifestindeki doğrulanmış dosyayla eşleşmiyor.' }
  $iconLocation = $IconPath + ',0'
}
$shortcut = $shell.CreateShortcut($shortcutFile)
$shortcut.TargetPath = $pwsh
$shortcut.Arguments = $arguments
$shortcut.WorkingDirectory = $repoRoot
$shortcut.WindowStyle = 7
$shortcut.Description = 'Zentra Inventory Depo — bu bilgisayardaki normal veri profili; varsayılan tarayıcıda yerel uygulama.'
$shortcut.IconLocation = $iconLocation
$shortcut.Save()
$readback = $shell.CreateShortcut($shortcutFile)
if ($readback.TargetPath -ne $pwsh -or $readback.Arguments -ne $arguments -or $readback.WorkingDirectory -ne $repoRoot -or $readback.WindowStyle -ne 7 -or $readback.IconLocation -ne $iconLocation) { throw 'Kısayol okuma kontrolü geçmedi.' }
$proof = [pscustomobject]@{ format='zentra-desktop-shortcut-v1'; at=[DateTime]::UtcNow.ToString('o'); path=$shortcutFile; sha256=(Get-FileHash -LiteralPath $shortcutFile -Algorithm SHA256).Hash.ToLowerInvariant(); target=$readback.TargetPath; arguments=$readback.Arguments; workingDirectory=$readback.WorkingDirectory; windowStyle=$readback.WindowStyle; icon=$readback.IconLocation; appKind='local-web-app-in-default-browser'; registryChange=$false; executionPolicyChange=$false; scheduledTask=$false; windowsService=$false; openedBrowser=$false }
$proof | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $repoRoot '.local\desktop-shortcut-receipt.json') -Encoding utf8
Write-Output ($proof | ConvertTo-Json -Depth 6 -Compress)
