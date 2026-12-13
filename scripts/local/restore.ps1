param([Parameter(Mandatory=$true)][string]$ProfileFile,[Parameter(Mandatory=$true)][string]$BackupFile,[Parameter(Mandatory=$true)][guid]$RequestId)
. (Join-Path $PSScriptRoot 'backup-common.ps1')
$profile=Read-LocalProfile $ProfileFile;$id=$RequestId.ToString();$script:pgCallIndex=0;$script:queryIndex=0
New-Item -ItemType Directory -Force -Path $profile.backupDirectory|Out-Null
$script:workRoot=Join-Path $profile.base ('restores\'+$id);Assert-Inside $profile.base $script:workRoot
Assert-Local (-not(Test-Path -LiteralPath $script:workRoot)) 'RESTORE_REQUEST_ALREADY_EXISTS'
New-Item -ItemType Directory -Path $script:workRoot|Out-Null
$receipt=Join-Path $profile.backupDirectory ($id+'.restore-result.json')
$result=[ordered]@{kind='restore';requestId=$id;sourceProfileId=$profile.id;status='failed';originalDatabaseReplaced=$false;createdAt=[DateTime]::UtcNow.ToString('o')}
try{
 Use-LocalDatabase $profile
 Add-Type -AssemblyName System.IO.Compression.FileSystem
 $zip=[IO.Compression.ZipFile]::OpenRead((Resolve-Path -LiteralPath $BackupFile).Path)
 try{
  Assert-Local ($zip.Entries.Count -le ($script:BackupMaxMediaFiles+3) -and $zip.Entries.Count -ge 3) 'BACKUP_ENTRY_COUNT'
  $names=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach($entry in $zip.Entries){Assert-Local ($names.Add($entry.FullName) -and $entry.FullName -notmatch '\\|\.\.|^/' -and $entry.Length -le $script:BackupMaxBytes) 'UNSAFE_OR_DUPLICATE_ZIP_ENTRY'}
  $manifestEntry=$zip.GetEntry('manifest.json');$tagEntry=$zip.GetEntry('manifest.hmac')
  Assert-Local ($manifestEntry -and $manifestEntry.Length -le $script:BackupMaxManifestBytes -and $tagEntry -and $tagEntry.Length -eq 64) 'BACKUP_MANIFEST_REQUIRED'
  [byte[]]$manifestBytes=Read-ZipBytes $manifestEntry $script:BackupMaxManifestBytes
  $tag=[Text.Encoding]::ASCII.GetString((Read-ZipBytes $tagEntry 64))
  Assert-Local ($tag -match '^[a-f0-9]{64}$' -and [Security.Cryptography.CryptographicOperations]::FixedTimeEquals([Convert]::FromHexString($tag),[Convert]::FromHexString((Backup-Tag $manifestBytes)))) 'UNTRUSTED_BACKUP_SIGNATURE'
  $manifest=[Text.Encoding]::UTF8.GetString($manifestBytes)|ConvertFrom-Json
  Assert-Local ($manifest.format -eq 'zn-inventory-db-media-v1' -and $manifest.version -in @('1.1.0-local.20261020','1.1.1-local.20261020','1.1.2-local.20261020','1.2.0-local.20261025','1.2.1-local.20261026','1.3.0-local.20261028') -and $manifest.companyId -eq $profile.companyId -and $manifest.postgresMajor -eq 18 -and $manifest.database.path -eq 'database.dump' -and @($manifest.media).Count -le $script:BackupMaxMediaFiles) 'BACKUP_SCOPE_MISMATCH'
  $allowed=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase);foreach($name in @('manifest.json','manifest.hmac','database.dump','media/')){[void]$allowed.Add($name)}
  $files=@($manifest.database)+@($manifest.media);[long]$total=0
  foreach($file in $files){
   Assert-Local ($file.path -eq 'database.dump' -or ($file.path -match '^media/[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.(png|jpg|jpeg|webp|gif|avif)$' -and $file.path -notmatch '\.\.')) 'MANIFEST_FILE_PATH'
   Assert-Local ($file.sha256 -match '^[a-f0-9]{64}$' -and $file.bytes -ge 0 -and $file.bytes -le $script:BackupMaxBytes) 'MANIFEST_FILE_FIELDS'
   if($file.path -ne 'database.dump'){Assert-Local ($allowed.Add($file.path)) 'DUPLICATE_MANIFEST_MEDIA'}
   $entry=$zip.GetEntry($file.path);Assert-Local ($entry -and $entry.Length -eq $file.bytes) 'ZIP_MANIFEST_SIZE_MISMATCH';$total+=$entry.Length
   Assert-Local ($total -le $script:BackupMaxBytes) 'BACKUP_EXPANDED_SIZE_LIMIT'
   $target=Join-Path $script:workRoot $file.path;Assert-Inside $script:workRoot $target;New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target)|Out-Null
   $inputStream=$entry.Open();$outputStream=[IO.File]::Open($target,[IO.FileMode]::CreateNew);try{Copy-LimitedStream $inputStream $outputStream $file.bytes}finally{$inputStream.Dispose();$outputStream.Dispose()}
   Assert-Local ((Get-Item -LiteralPath $target).Length -eq $file.bytes -and (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -eq $file.sha256) 'RESTORE_FILE_HASH_MISMATCH'
  }
  foreach($entry in $zip.Entries){Assert-Local ($allowed.Contains($entry.FullName)) 'UNDECLARED_ZIP_ENTRY'}
 }finally{$zip.Dispose()}
 $database='nhinv_restore_'+$RequestId.ToString('N').Substring(0,16)
 [void](Run-LocalPg 'createdb' @('-h','127.0.0.1','-p',"$($profile.database.port)",'-U',$profile.database.user,$database));$result.createdDatabase=$database
 [void](Run-LocalPg 'pg_restore' @('-h','127.0.0.1','-p',"$($profile.database.port)",'-U',$profile.database.user,'-d',$database,'--no-owner','--no-privileges','--exit-on-error',(Join-Path $script:workRoot 'database.dump')))
 $company=Local-Sql $database 'SELECT id::text FROM inventory_company WHERE singleton=true;';Assert-Local ($company -eq $profile.companyId) 'RESTORED_COMPANY_MISMATCH'
 $actualMigrations=Local-Sql $database "SELECT coalesce(json_agg(json_build_object('name',name,'checksum',checksum) ORDER BY name),'[]')::text FROM schema_migrations;"
 Assert-Local (($actualMigrations|ConvertFrom-Json|ConvertTo-Json -Compress) -eq ($manifest.migrations|ConvertTo-Json -Compress)) 'RESTORED_MIGRATIONS_MISMATCH'
 # Fail closed before upgrading a recovery copy. Even if an upgrade or the
 # policy audit below fails, this copy has no usable sessions or outbound grant.
 [void](Local-Sql $database "BEGIN; INSERT INTO system_state(key,value) VALUES('recovery_mode','true') ON CONFLICT(key) DO UPDATE SET value='true'; DELETE FROM sessions; COMMIT;")
 $upgrade=Start-Process -FilePath (Get-Command node).Source -ArgumentList @('"'+(Join-Path $PSScriptRoot 'migrate-restored.mjs')+'"','"'+$ProfileFile+'"',$database) -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $script:workRoot 'upgrade.out.log') -RedirectStandardError (Join-Path $script:workRoot 'upgrade.err.log')
 Assert-Local ($upgrade.WaitForExit(120000)) 'RESTORE_UPGRADE_TIMEOUT';Assert-Local ($upgrade.ExitCode -eq 0) 'RESTORE_UPGRADE_FAILED'
 $result.backupVersion=$manifest.version;$result.restoredApplicationVersion='1.3.0-local.20261028'
 $currentTables='audit_logs,channel_listings,channel_taxonomy_cache,external_order_lines,external_orders,external_packages,external_product_drafts,external_read_requests,external_read_state,idempotency_records,integration_inbox,integration_rate_events,integration_runtime_settings,integration_secret_challenges,integration_secret_vault,inventory_balances,inventory_company,inventory_integrations,inventory_movements,inventory_pick_events,inventory_reservations,inventory_return_inspections,inventory_variant_details,managed_channel_dispatches,managed_channel_jobs,managed_order_inbox,managed_order_lines,managed_products,product_publication_reviews,products,sale_lines,sale_operations,sales,schema_migrations,sessions,stock_issues,sync_attempts,sync_checkpoints,sync_dispatches,sync_jobs,system_state,users,variants'
 $actualTables=Local-Sql $database 'SELECT string_agg(tablename::text,'','' ORDER BY tablename::text COLLATE "C") FROM pg_tables WHERE schemaname=''public'';'
 Assert-Local ($actualTables -ceq $currentTables) 'RESTORED_TABLE_SET_UNKNOWN_OR_INCOMPLETE'
 # A restored policy is historical data, never permission to contact a provider.
 # The policy reset and its machine audit are one PostgreSQL statement, so an
 # audit failure cannot leave a half-reset policy. Only this new copy is changed.
 $pausedPolicies=Local-Sql $database @'
WITH prior AS (SELECT * FROM integration_runtime_settings FOR UPDATE),
paused AS (
 UPDATE integration_runtime_settings s SET reads_enabled=false,writes_enabled=false,orders_enabled=false,
  paused=true,version=s.version+1,updated_at=clock_timestamp()
 FROM prior p WHERE s.provider=p.provider
 RETURNING s.provider,s.company_id,s.environment,s.seller_id,s.version,s.updated_at,
  p.version AS before_version,p.reads_enabled AS before_reads,p.writes_enabled AS before_writes,
  p.orders_enabled AS before_orders,p.paused AS before_paused
),audited AS (
 INSERT INTO audit_logs(id,actor_id,action,entity_id,detail,created_at)
 SELECT gen_random_uuid(),NULL,'integration.runtime.recovery-paused',provider,
  jsonb_build_object('provider',provider,'companyId',company_id::text,'environment',environment,'sellerId',seller_id,
   'before',jsonb_build_object('version',before_version,'readsEnabled',before_reads,'writesEnabled',before_writes,'ordersEnabled',before_orders,'paused',before_paused),
   'after',jsonb_build_object('version',version,'readsEnabled',false,'writesEnabled',false,'ordersEnabled',false,'paused',true),
   'reason','restored-copy','automaticResumeAllowed',false),updated_at
 FROM paused RETURNING id
) SELECT count(*) FROM audited;
'@
 Assert-Local ($pausedPolicies -match '^[0-9]+$') 'RESTORED_POLICY_RESET_UNCONFIRMED'
 $mismatches=Local-Sql $database 'SELECT count(*) FROM inventory_balances b WHERE b.balance<>(SELECT coalesce(sum(delta),0) FROM inventory_movements m WHERE m.variant_id=b.variant_id) OR b.reserved<>(SELECT coalesce(sum(reserved_delta),0) FROM inventory_movements m WHERE m.variant_id=b.variant_id) OR b.allocated<>(SELECT coalesce(sum(allocated_delta),0) FROM inventory_movements m WHERE m.variant_id=b.variant_id);';Assert-Local ($mismatches -eq '0') 'RESTORE_LEDGER_MISMATCH'
 $filesRoot=Join-Path $script:workRoot 'files';$images=Join-Path (Join-Path $filesRoot $profile.companyId) 'images';New-Item -ItemType Directory -Force -Path $images|Out-Null
 foreach($file in @($manifest.media)){Copy-Item -LiteralPath (Join-Path $script:workRoot $file.path) -Destination (Join-Path $images ([IO.Path]::GetFileName($file.path)))}
 $restored=$profile|ConvertTo-Json -Depth 10|ConvertFrom-Json;$restored.id=[guid]::NewGuid().ToString();$restored.database.name=$database;$restored.filesRoot=$filesRoot;$restored.runtimeDirectory=Join-Path $script:workRoot 'runtime';$restored.backupDirectory=Join-Path $script:workRoot 'backups';$restored.cookieName='nhinv_'+$RequestId.ToString('N').Substring(0,16)
 # RECOVERY_PROFILE_ACTIVATION_BEGIN
 # Recovery copies retain existing HTTPS metadata but never inherit outbound
 # activation or a source-profile-bound website signing key path. No key moves.
 foreach($activation in @('websiteRuntimeActivation','channelRuntimeActivation','configurationActionsApproved')){$restored.PSObject.Properties.Remove($activation)}
 $restored.closedPreview=$true
 # RECOVERY_PROFILE_ACTIVATION_END
 $ports=@($profile.database.port);foreach($kind in @('api','console','store')){do{$port=Free-LocalPort}while($port -in $ports);$ports+=$port;$restored.ports.$kind=$port}
 $restored|Add-Member -NotePropertyName restoredFrom -NotePropertyValue $id -Force
 $restored|Add-Member -NotePropertyName databaseOwnerProfileFile -NotePropertyValue $(if($profile.databaseOwnerProfileFile){$profile.databaseOwnerProfileFile}else{$profile.profileFile}) -Force
 $newProfile=Join-Path $script:workRoot 'profile.json';$restored.PSObject.Properties.Remove('base');$restored.PSObject.Properties.Remove('profileFile');Write-LocalJson $newProfile $restored
 $result.status='completed';$result.profileFile=$newProfile;$result.mediaFiles=@($manifest.media).Count;$result.recoveryMode=$true;$result.sessionsCleared=$true;$result.ledgerMatches=$true;$result.profileId=$restored.id;$result.runtimeGrantsPaused=[int]$pausedPolicies;$result.profileActivationCleared=$true
 Write-LocalJson $receipt $result
}catch{$result.failure=$_.Exception.Message;Write-LocalJson $receipt $result}
finally{Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue;$script:databasePassword=$null}
$result|ConvertTo-Json -Compress
if($result.status -ne 'completed'){exit 1}
