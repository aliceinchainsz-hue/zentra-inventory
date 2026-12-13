param(
 [Parameter(Mandatory=$true)][string]$BackupFile,
 [string]$ProofRunId='',
 [string]$ProofSourceDigest=''
)
$ErrorActionPreference='Stop'
$proofRequested=$ProofRunId -ne '' -or $ProofSourceDigest -ne ''
if($proofRequested -and ($ProofRunId -cnotmatch '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' -or $ProofSourceDigest -cnotmatch '^[0-9a-f]{64}$')){throw 'Geçersiz izole kurtarma kanıtı kapsamı.'}
$projectRoot=Split-Path -Parent $PSScriptRoot
$localRoot=Join-Path $projectRoot '.local'
$resolvedBackup=(Resolve-Path -LiteralPath $BackupFile).Path
$manifest=Get-Content -LiteralPath "$resolvedBackup.json" -Raw | ConvertFrom-Json
if((Get-FileHash -LiteralPath $resolvedBackup -Algorithm SHA256).Hash -ne $manifest.sha256){throw 'Yedek özeti uyuşmuyor.'}
if($proofRequested -and ($manifest.format -ne 1 -or $manifest.database -cnotmatch '^zentra_test_[0-9]+$')){throw 'Kanıt yalnız ayrı test yedeği için üretilebilir.'}
$restoredDatabase='zentra_restore_'+(Get-Date -Format 'yyyyMMddHHmmss')+'_'+[guid]::NewGuid().ToString('N').Substring(0,8)
$env:PGPASSWORD=[IO.File]::ReadAllText((Join-Path $localRoot 'database-password')).Trim()
try{
 & (Join-Path $localRoot 'pgsql/bin/createdb.exe') -h 127.0.0.1 -p 54329 -U zentra $restoredDatabase
 if($LASTEXITCODE -ne 0){throw 'İzole kurtarma veritabanı oluşturulamadı.'}
 & (Join-Path $localRoot 'pgsql/bin/pg_restore.exe') -h 127.0.0.1 -p 54329 -U zentra -d $restoredDatabase --exit-on-error --no-owner $resolvedBackup
 if($LASTEXITCODE -ne 0){throw 'Kurtarma başarısız; yeni izole veritabanı inceleme için tutuldu.'}
 & (Join-Path $localRoot 'pgsql/bin/psql.exe') -h 127.0.0.1 -p 54329 -U zentra -d $restoredDatabase -v ON_ERROR_STOP=1 -c "INSERT INTO system_state(key,value) VALUES('recovery_mode','true') ON CONFLICT(key) DO UPDATE SET value='true'; DELETE FROM sessions;"
  if($LASTEXITCODE -ne 0){throw 'Kurtarma kontrolü başarısız.'}
 $mismatches=& (Join-Path $localRoot 'pgsql/bin/psql.exe') -h 127.0.0.1 -p 54329 -U zentra -d $restoredDatabase -tAc "SELECT count(*) FROM inventory_balances b WHERE b.balance <> (SELECT coalesce(sum(delta),0) FROM inventory_movements m WHERE m.variant_id=b.variant_id) OR b.reserved <> (SELECT coalesce(sum(reserved_delta),0) FROM inventory_movements m WHERE m.variant_id=b.variant_id) OR b.allocated <> (SELECT coalesce(sum(allocated_delta),0) FROM inventory_movements m WHERE m.variant_id=b.variant_id)"
 if($LASTEXITCODE -ne 0 -or $mismatches -ne '0'){throw 'Hareket defteri ile stok bakiyesi/rezervasyon/tahsis uyuşmuyor. Kurtarma kapalı durumda bırakıldı.'}
 if($proofRequested){
  # Keep native timestamp text out of ConvertFrom-Json's date coercion. This
  # works on PowerShell7 versions without the newer -DateKind String option.
  $identitySql="SET TIME ZONE 'UTC'; SELECT json_build_object('name',current_database(),'owner',current_user,'database_owner',pg_get_userbyid((SELECT datdba FROM pg_database WHERE datname=current_database())),'started','postmaster:' || pg_postmaster_start_time()::text,'address',host(inet_server_addr()),'port',inet_server_port(),'sessions',(SELECT count(*) FROM sessions),'recoveryMode',(SELECT value='true'::jsonb FROM system_state WHERE key='recovery_mode'))::text"
  $identityRows=@(& (Join-Path $localRoot 'pgsql/bin/psql.exe') -X -w -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 54329 -U zentra -d $restoredDatabase -q -tAc $identitySql)
  if($LASTEXITCODE -ne 0 -or $identityRows.Count -ne 1){throw 'Kurtarma kimliği okunamadı.'}
  $identity=$identityRows[0] | ConvertFrom-Json
  if($identity.name -ne $restoredDatabase -or $identity.owner -ne 'zentra' -or $identity.database_owner -ne 'zentra' -or $identity.address -ne '127.0.0.1' -or $identity.port -ne 54329 -or $identity.sessions -ne 0 -or $identity.recoveryMode -ne $true -or $identity.started -isnot [string] -or -not $identity.started.StartsWith('postmaster:')){throw 'Kurtarma güvenlik kimliği uyuşmuyor.'}
  $receipt=[ordered]@{format=1;kind='zentra-isolated-restore';runId=$ProofRunId;sourceDigest=$ProofSourceDigest;backupSha256=([string]$manifest.sha256).ToLowerInvariant();fixtureDatabase=$manifest.database;restoredDatabase=$restoredDatabase;databaseIdentity=[ordered]@{name=$identity.name;owner=$identity.owner;database_owner=$identity.database_owner;started=$identity.started.Substring(11);address=$identity.address;port=$identity.port};safety=[ordered]@{sessions=0;recoveryMode=$true;ledgerMismatches=0}}
  [Console]::Out.WriteLine('ZENTRA_RESTORE_RECEIPT '+($receipt | ConvertTo-Json -Depth 4 -Compress))
 }
 Write-Host 'Hareket defteri, bakiye, rezervasyon ve tahsis kontrolü geçti.'
 Write-Host "İzole kurtarma hazır: $restoredDatabase. Satışlar kapalı; dış siparişler ve kanal stoku uzlaştırılmadan kullanıma açmayın."
}finally{Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue}
