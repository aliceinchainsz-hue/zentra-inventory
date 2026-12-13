param([string]$ProfileFile=(Join-Path (Split-Path -Parent $PSScriptRoot) '.local\profile.json'),[switch]$NoBrowser,[ValidateRange(1,600)][int]$WaitSeconds=120)
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'local\backup-common.ps1')
$profile=Read-LocalProfile $ProfileFile;$ProfileFile=$profile.profileFile
if($profile.format -ne 'zn-inventory-local-profile-v1'){throw 'Yerel profil doğrulanamadı.'}
$scheme=if($profile.https){'https'}else{'http'}
$leaseFile=Join-Path $profile.runtimeDirectory 'lease.json'
$ready=$false;$pending=$false
if(Test-Path -LiteralPath $leaseFile){$lease=Read-SharedJson $leaseFile;if($lease.state -eq 'ready' -and $lease.profileId -eq $profile.id){try{$health=Invoke-RestMethod ($scheme+'://127.0.0.1:'+$profile.ports.api+'/api/health') -TimeoutSec 3;$ready=$health.localProfileId -eq $profile.id -and $health.version -eq '1.3.0-local.20261028'}catch{}}}
if(-not $ready){
 New-Item -ItemType Directory -Force -Path $profile.runtimeDirectory|Out-Null
 $node=(Get-Command node).Source
 $lockFile=Join-Path $profile.runtimeDirectory 'supervisor.lock';$process=$null
 if(Test-Path -LiteralPath $lockFile){$reconciliation=& $node (Join-Path $root 'scripts\local\reconcile-runtime.mjs') $ProfileFile;Assert-Local ($LASTEXITCODE -eq 0) 'EXISTING_RUNTIME_OWNERSHIP_UNCONFIRMED';[void]($reconciliation|ConvertFrom-Json)}
 if(-not(Test-Path -LiteralPath $lockFile)){$process=Start-Process -FilePath $node -ArgumentList @('"'+(Join-Path $root 'scripts\local\supervisor.mjs')+'"','"'+$ProfileFile+'"') -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $profile.runtimeDirectory 'supervisor.out.log') -RedirectStandardError (Join-Path $profile.runtimeDirectory 'supervisor.err.log')}
 $deadline=[DateTime]::UtcNow.AddSeconds($WaitSeconds)
 while([DateTime]::UtcNow -lt $deadline){
  if(Test-Path -LiteralPath $leaseFile){try{$lease=Read-SharedJson $leaseFile;if($lease.profileId -eq $profile.id -and $lease.state -eq 'ready'){$health=Invoke-RestMethod ($scheme+'://127.0.0.1:'+$profile.ports.api+'/api/health') -TimeoutSec 3;if($health.localProfileId -eq $profile.id -and $health.version -eq '1.3.0-local.20261028'){$ready=$true;break}}}catch{if($_.Exception.Message -like 'Yerel uygulama açılamadı:*'){throw}}}
  if($lease -and $lease.profileId -eq $profile.id -and $lease.state -eq 'database-pending'){$pending=$true;break}
  if($process -and $process.HasExited){throw 'Başlatıcı kapandı; özel runtime klasöründeki hata kaydını inceleyin.'}
  Start-Sleep -Milliseconds 250
 }
 if(-not $ready -and -not $pending -and $lease -and $lease.profileId -eq $profile.id -and $lease.state -eq 'starting'){
  $owner=Get-CimInstance Win32_Process -Filter ('ProcessId='+$lease.supervisorPid) -ErrorAction SilentlyContinue
  if($owner.Name -eq 'node.exe' -and $owner.CommandLine.Contains((Join-Path $root 'scripts\local\supervisor.mjs'),[StringComparison]::OrdinalIgnoreCase) -and $owner.CommandLine.Contains($ProfileFile,[StringComparison]::OrdinalIgnoreCase)){$pending=$true}
 }
 if(-not $ready -and -not $pending){throw 'Açılış süresi doldu; süreçlere zorla müdahale edilmedi.'}
}
if($pending){[pscustomobject]@{Status='starting';Version='1.3.0-local.20261028';ProfileId=$profile.id;Phase=$lease.phase;Message='Açılış sürüyor. Biraz sonra aynı kısayolu yeniden açın.';ExistingProcessesPreserved=$true}|ConvertTo-Json -Compress;exit 0}
$url=$scheme+'://localhost:'+$profile.ports.console
if(-not $NoBrowser){Start-Process $url|Out-Null}
[pscustomobject]@{Status='ready';Version='1.3.0-local.20261028';Inventory=$url;Store=($scheme+'://localhost:'+$profile.ports.store+'/magaza')}|ConvertTo-Json -Compress
