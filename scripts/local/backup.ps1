param([Parameter(Mandatory=$true)][string]$ProfileFile,[Parameter(Mandatory=$true)][guid]$RequestId)
. (Join-Path $PSScriptRoot 'backup-common.ps1')
$profile=Read-LocalProfile $ProfileFile;$id=$RequestId.ToString();$script:pgCallIndex=0;$script:queryIndex=0
New-Item -ItemType Directory -Force -Path $profile.backupDirectory|Out-Null
$resultFile=Join-Path $profile.backupDirectory ($id+'.backup-result.json')
$archive=Join-Path $profile.backupDirectory ('ZentraInventory-'+$id+'.zip')
if(Test-Path -LiteralPath $resultFile){$old=Get-Content -LiteralPath $resultFile -Raw|ConvertFrom-Json;Assert-Local ($old.status -eq 'completed' -and $old.requestId -eq $id -and (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -eq $old.sha256) 'PRIOR_BACKUP_OUTCOME_UNCONFIRMED';Assert-BackupArchiveCapacity $archive;$old|ConvertTo-Json -Compress;exit 0}
Assert-Local (-not(Test-Path -LiteralPath $archive)) 'BACKUP_OUTCOME_UNCONFIRMED'
$script:workRoot=Join-Path $profile.backupDirectory ('work-'+$id);Assert-Inside $profile.backupDirectory $script:workRoot
Assert-Local (-not(Test-Path -LiteralPath $script:workRoot)) 'BACKUP_WORK_ALREADY_EXISTS'
New-Item -ItemType Directory -Path $script:workRoot|Out-Null
$stage=Join-Path $script:workRoot 'content';New-Item -ItemType Directory -Path $stage|Out-Null
$result=[ordered]@{kind='backup';requestId=$id;profileId=$profile.id;status='failed';createdAt=[DateTime]::UtcNow.ToString('o')}
try{
 Use-LocalDatabase $profile
 $company=Local-Sql $profile.database.name 'SELECT id::text FROM inventory_company WHERE singleton=true;'
 Assert-Local ($company -eq $profile.companyId) 'BACKUP_COMPANY_MISMATCH'
 $imageRoot=Join-Path (Join-Path $profile.filesRoot $profile.companyId) 'images'
 $mediaPlan=Get-BackupMediaPlan $imageRoot
 $dump=Join-Path $stage 'database.dump'
 [void](Run-LocalPg 'pg_dump' @('-h','127.0.0.1','-p',"$($profile.database.port)",'-U',$profile.database.user,'-d',$profile.database.name,'-Fc','-f',$dump))
 [long]$dumpBytes=(Get-Item -LiteralPath $dump).Length
 # File publication precedes a DB image reference, so scan after the DB snapshot.
 $mediaPlan=Get-BackupMediaPlan $imageRoot
 Assert-BackupCapacity $mediaPlan.Images.Count $dumpBytes $mediaPlan.Bytes
 $media=Join-Path $stage 'media';New-Item -ItemType Directory -Path $media|Out-Null
 $entries=@();[long]$copiedMediaBytes=0
 if(Test-Path -LiteralPath $imageRoot){
  Assert-Local (((Get-Item -LiteralPath $imageRoot).Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) 'LINKED_MEDIA_ROOT'
  foreach($image in $mediaPlan.Images){
   if($image.Name -match '\.upload-[a-f0-9-]+\.tmp$'){continue}
   Assert-Local ($image.Name -match '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.(png|jpg|jpeg|webp|gif|avif)$' -and $image.Name -notmatch '\.\.' -and ($image.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) 'UNSAFE_MEDIA_FILE'
   $target=Join-Path $media $image.Name;Copy-Item -LiteralPath $image.FullName -Destination $target
   $copiedMediaBytes+=(Get-Item -LiteralPath $target).Length
   Assert-BackupCapacity ($entries.Count+1) $dumpBytes $copiedMediaBytes
   $hash=(Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant()
   Assert-Local ($hash -eq (Get-FileHash -LiteralPath $image.FullName -Algorithm SHA256).Hash) 'MEDIA_CHANGED_DURING_BACKUP'
   if($image.Name -match '^([a-f0-9]{64})\.'){Assert-Local ($Matches[1] -eq $hash) 'MANAGED_IMAGE_HASH_MISMATCH'}
   $entries+=[ordered]@{path=('media/'+$image.Name);bytes=(Get-Item -LiteralPath $target).Length;sha256=$hash}
  }
 }
 $migrations=Local-Sql $profile.database.name "SELECT coalesce(json_agg(json_build_object('name',name,'checksum',checksum) ORDER BY name),'[]')::text FROM schema_migrations;"
 $manifest=[ordered]@{format='zn-inventory-db-media-v1';version='1.3.0-local.20261028';companyId=$profile.companyId;createdAt=[DateTime]::UtcNow.ToString('o');postgresMajor=18;database=[ordered]@{path='database.dump';bytes=(Get-Item -LiteralPath $dump).Length;sha256=(Get-FileHash -LiteralPath $dump -Algorithm SHA256).Hash.ToLowerInvariant()};migrations=($migrations|ConvertFrom-Json);media=$entries}
 $manifestFile=Join-Path $stage 'manifest.json';Write-LocalJson $manifestFile $manifest
 Assert-Local ((Get-Item -LiteralPath $manifestFile).Length -le $script:BackupMaxManifestBytes) 'BACKUP_MANIFEST_SIZE_LIMIT'
 [IO.File]::WriteAllText((Join-Path $stage 'manifest.hmac'),(Backup-Tag ([IO.File]::ReadAllBytes($manifestFile))))
 Add-Type -AssemblyName System.IO.Compression.FileSystem
 $partial=Join-Path $profile.backupDirectory ('ZentraInventory-'+$id+'.partial.zip')
 [IO.Compression.ZipFile]::CreateFromDirectory($stage,$partial,[IO.Compression.CompressionLevel]::Optimal,$false)
 Assert-BackupArchiveCapacity $partial
 Move-Item -LiteralPath $partial -Destination $archive -ErrorAction Stop
 $result.status='completed';$result.fileName=Split-Path -Leaf $archive;$result.sha256=(Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant();$result.bytes=(Get-Item -LiteralPath $archive).Length;$result.mediaFiles=$entries.Count;$result.companyId=$profile.companyId
 Write-LocalJson $resultFile $result
}catch{$result.failure=$_.Exception.Message;Write-LocalJson $resultFile $result}
finally{Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue;$script:databasePassword=$null}
$result|ConvertTo-Json -Compress
if($result.status -ne 'completed'){exit 1}
