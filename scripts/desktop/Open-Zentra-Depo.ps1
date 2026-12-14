[CmdletBinding()]
param(
  [string]$ManifestPath = (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) '.local\desktop-release.json'),
  [switch]$NoOpen,
  [switch]$NoUi
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$launchMutex = $null
$mutexHeld = $false
$requestId = [guid]::NewGuid().ToString()
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$runtimeRoot = Join-Path $repoRoot '.local\desktop-runtime'
$result = $null
$startedSupervisor = $false

function Quote-ZentraArgument([string]$Value) {
  if ($Value.Contains('"') -or $Value.Contains("`r") -or $Value.Contains("`n")) { throw 'Beklenmeyen dosya yolu.' }
  return '"' + $Value + '"'
}
function Invoke-ZentraInspection([string]$Label) {
  $file = Join-Path $runtimeRoot "requests\$requestId-$Label.json"
  & $nodePath (Join-Path $PSScriptRoot 'desktop-launcher.mjs') inspect --manifest $ManifestPath --result $file | Out-Null
  $native = $LASTEXITCODE
  if (-not (Test-Path -LiteralPath $file)) { throw "Depo sürümü veya veri profili doğrulanamadı. Tanı kaydı: $runtimeRoot" }
  $value = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
  return [pscustomobject]@{ native = $native; value = $value; path = $file }
}

try {
  $ManifestPath = [IO.Path]::GetFullPath($ManifestPath)
  if ($ManifestPath -ne [IO.Path]::GetFullPath((Join-Path $repoRoot '.local\desktop-release.json'))) { throw 'Başlatıcı yalnız bu projenin normal veri profilini açar.' }
  $release = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($release.format -ne 'zentra-desktop-release-v1' -or [IO.Path]::GetFullPath($release.repoPath) -ne [IO.Path]::GetFullPath($repoRoot)) { throw 'Depo teslimi bu proje profilini tanımlamıyor.' }
  $nodePath = $release.nodeExecutablePath
  if (-not $nodePath -or $nodePath -notmatch '^[A-Za-z]:[\\/]' -or -not [IO.Path]::IsPathRooted($nodePath) -or -not (Test-Path -LiteralPath $nodePath -PathType Leaf) -or $release.nodeExecutableSha256 -notmatch '^[a-f0-9]{64}$') { throw 'Doğrulanmış Node uygulama dosyası bulunamadı; Explorer PATH ayarı değiştirilmedi.' }
  if ((Get-FileHash -LiteralPath $nodePath -Algorithm SHA256).Hash.ToLowerInvariant() -ne $release.nodeExecutableSha256) { throw 'Node uygulama dosyası teslim hash ile eşleşmiyor; yeni servis açılmadı.' }
  $hash = [Security.Cryptography.SHA256]::Create()
  try { $rootBytes = [Text.Encoding]::UTF8.GetBytes([IO.Path]::GetFullPath($repoRoot).TrimEnd('\').ToLowerInvariant()); $rootHash = [BitConverter]::ToString($hash.ComputeHash($rootBytes)).Replace('-','').ToLowerInvariant() } finally { $hash.Dispose() }
  $launchMutex = [Threading.Mutex]::new($false, ('Local\ZentraDepo-' + $rootHash.Substring(0,24)))
  try { $mutexHeld = $launchMutex.WaitOne([TimeSpan]::FromSeconds(150)) } catch [Threading.AbandonedMutexException] { $mutexHeld = $true }
  if (-not $mutexHeld) { throw 'Başka bir depo açılışı sürüyor. Biraz sonra tekrar deneyin.' }
  New-Item -ItemType Directory -Path (Join-Path $runtimeRoot 'requests') -Force | Out-Null
  $inspection = Invoke-ZentraInspection 'before'
  if ($inspection.native -eq 10 -and $inspection.value.decision.action -eq 'start-owned') {
    $samples = @()
    $resourceReady = $false
    for ($attempt=0; $attempt -lt 10; $attempt++) {
      $processors = @(Get-CimInstance Win32_Processor -ErrorAction Stop)
      $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
      if (-not $processors.Count -or $null -eq $os.FreePhysicalMemory -or @($processors | Where-Object {$null -eq $_.LoadPercentage}).Count) { throw 'Kaynak ölçümü doğrulanamadı; yeni servis açılmadı.' }
      $cpu = [double](($processors | Measure-Object -Property LoadPercentage -Average).Average)
      $freeKiB = [double]$os.FreePhysicalMemory
      if ($cpu -lt 0 -or $cpu -gt 100 -or $freeKiB -le 0) { throw 'Kaynak ölçümü geçersiz; yeni servis açılmadı.' }
      $samples += [pscustomobject]@{ at=[DateTime]::UtcNow.ToString('o'); globalCpuPercent=$cpu; freePhysicalMemoryKiB=$freeKiB }
      if ($cpu -le 35 -and $freeKiB -ge 6291456) { $resourceReady=$true; break }
      if ($attempt -lt 9) { Start-Sleep -Seconds 3 }
    }
    [pscustomobject]@{ format='zentra-desktop-resource-gate-v1'; requestId=$requestId; passed=$resourceReady; maximumCpuPercent=35; minimumFreePhysicalMemoryKiB=6291456; scope='global-machine-observation'; samples=$samples } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $runtimeRoot "requests\$requestId-resource-gate.json") -Encoding utf8
    if (-not $resourceReady) { throw 'Bilgisayar şu anda yoğun; yeni depo servisi açılmadı. Mevcut programlar korunuyor. Biraz sonra aynı kısayolu tekrar açabilirsiniz.' }
    $runId = [guid]::NewGuid().ToString()
    $readyFile = Join-Path $runtimeRoot "requests\$requestId-ready.json"
    $entry = Join-Path $PSScriptRoot 'desktop-launcher.mjs'
    $arguments = @((Quote-ZentraArgument $entry),'serve','--manifest',(Quote-ZentraArgument $ManifestPath),'--result',(Quote-ZentraArgument $readyFile),'--run-id',$runId)
    # Keep this exact process object. No rediscovery/adoption by PID occurs.
    $supervisor = Start-Process -FilePath $nodePath -ArgumentList $arguments -WorkingDirectory $repoRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $runtimeRoot "requests\$requestId-supervisor.out.log") -RedirectStandardError (Join-Path $runtimeRoot "requests\$requestId-supervisor.err.log")
    $startedSupervisor = $true
    $supervisor.PriorityClass = [Diagnostics.ProcessPriorityClass]::BelowNormal
    $supervisor.ProcessorAffinity = [IntPtr]3
    [pscustomobject]@{ format='zentra-desktop-owned-launch-v1'; runId=$runId; requestId=$requestId; pid=$supervisor.Id; createdAt=$supervisor.StartTime.ToUniversalTime().ToString('o'); ownership='original-Start-Process-object'; windowStyle='Hidden'; priority='BelowNormal'; processorAffinityMask=3; rediscoveredByPid=$false } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $runtimeRoot "requests\$requestId-launch.json") -Encoding utf8
    $deadline = [DateTime]::UtcNow.AddSeconds(120)
    while ([DateTime]::UtcNow -lt $deadline -and -not (Test-Path -LiteralPath $readyFile)) {
      if ($supervisor.HasExited) { $supervisor.WaitForExit(); throw "Depo açılışı tamamlanamadı (native $($supervisor.ExitCode)). Kaydı inceleyin: $runtimeRoot" }
      Start-Sleep -Milliseconds 350
    }
    if (-not (Test-Path -LiteralPath $readyFile)) { throw "Depo açılışı doğrulanamadı; çalışan süreçler korunuyor. Kaydı inceleyin: $runtimeRoot" }
    $ready = Get-Content -LiteralPath $readyFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($ready.status -ne 'ready' -or $ready.runId -ne $runId -or $ready.releaseId -ne $inspection.value.releaseId) { throw 'Depo açılış kimliği eşleşmedi; süreçler korunuyor.' }
    $inspection = Invoke-ZentraInspection 'after'
  }
  if ($inspection.native -ne 0 -or $inspection.value.decision.action -ne 'reuse') {
    $code = $inspection.value.decision.code
    throw "Doğru depo örneği doğrulanamadı ($code). Diğer programlara dokunulmadı. Kaydı inceleyin: $($inspection.path)"
  }
  $url = 'http://127.0.0.1:3000'
  if (-not $NoOpen) { Start-Process -FilePath $url }
  $result = [pscustomobject]@{ format='zentra-desktop-open-v1'; status='ready'; requestId=$requestId; releaseId=$inspection.value.releaseId; sourceDigest=$inspection.value.sourceDigest; normalProfile=$inspection.value.normalProfile; inspection=$inspection.path; browserLaunchRequested=(-not $NoOpen); browserVisibilityVerified=$false; url=$url; appKind='local-web-app-in-default-browser'; existingProcessControl=$false; newSupervisorStarted=$startedSupervisor; at=[DateTime]::UtcNow.ToString('o') }
  $result | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $runtimeRoot "requests\$requestId-open.json") -Encoding utf8
  Write-Output ($result | ConvertTo-Json -Depth 8 -Compress)
  exit 0
} catch {
  $message = $_.Exception.Message
  if (-not $NoUi) {
    try { Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.MessageBox]::Show($message, 'Zentra Inventory Depo', [Windows.Forms.MessageBoxButtons]::OK, [Windows.Forms.MessageBoxIcon]::Warning) | Out-Null } catch {}
  }
  Write-Error $message -ErrorAction Continue
  exit 1
} finally {
  if ($mutexHeld -and $launchMutex) { $launchMutex.ReleaseMutex() }
  if ($launchMutex) { $launchMutex.Dispose() }
}
