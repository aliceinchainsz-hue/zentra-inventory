param([string]$ProfileFile=(Join-Path (Split-Path -Parent $PSScriptRoot) '.local\profile.json'),[switch]$StopDatabase)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'local\backup-common.ps1')
$profile=Read-LocalProfile $ProfileFile
$leaseFile=Join-Path $profile.runtimeDirectory 'lease.json'
if(Test-Path -LiteralPath $leaseFile){
 $lease=Read-SharedJson $leaseFile
 Assert-Local ($lease.profileId -eq $profile.id -and $lease.runId -match '^[a-f0-9-]{36}$') 'RUNTIME_OWNER_MISMATCH'
 Write-LocalJson (Join-Path $profile.runtimeDirectory 'stop.json') @{action='stop';runId=$lease.runId}
 $deadline=[DateTime]::UtcNow.AddSeconds(65)
 do{Start-Sleep -Milliseconds 250;$lease=Read-SharedJson $leaseFile;if($lease.state -eq 'stopped'){break}}while([DateTime]::UtcNow -lt $deadline)
 Assert-Local ($lease.state -eq 'stopped') 'OWNED_APPLICATION_CLOSE_UNCONFIRMED'
}
if($StopDatabase){
 $script:workRoot=$profile.runtimeDirectory;$script:pgCallIndex=0;$script:queryIndex=0;Use-LocalDatabase $profile
 try{
  $active=Local-Sql $profile.database.name 'SELECT count(*) FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND backend_type=''client backend'';'
  Assert-Local ($active -eq '0') 'DATABASE_STILL_USED_BY_ANOTHER_LOCAL_PROFILE'
  $lines=Get-Content -LiteralPath (Join-Path $profile.database.dataDirectory 'postmaster.pid') -TotalCount 4
  Assert-Local ([IO.Path]::GetFullPath($lines[1]) -eq [IO.Path]::GetFullPath($profile.database.dataDirectory) -and $lines[3] -eq "$($profile.database.port)") 'DATABASE_PROCESS_OWNER_MISMATCH'
  [void](Run-LocalPg 'pg_ctl' @('-D',$profile.database.dataDirectory,'-m','fast','-w','-t','45','stop'))
 }finally{Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue;$script:databasePassword=$null}
}
Write-Output 'Yerel uygulama kapandı. Kullanıcı süreçlerine zorla müdahale edilmedi.'
