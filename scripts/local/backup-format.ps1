# A completed writer archive must fit the reader and upload capacity.
$script:BackupMaxMediaFiles=10000
$script:BackupMaxBytes=[long](5GB)
$script:BackupMaxManifestBytes=[long](8MB)
function Assert-BackupCapacity([long]$mediaCount,[long]$databaseBytes,[long]$mediaBytes){
 if($mediaCount -lt 0 -or $mediaCount -gt $script:BackupMaxMediaFiles){throw 'BACKUP_MEDIA_COUNT_LIMIT'}
 if($databaseBytes -lt 0 -or $mediaBytes -lt 0 -or $databaseBytes -gt $script:BackupMaxBytes -or $mediaBytes -gt ($script:BackupMaxBytes-$databaseBytes)){throw 'BACKUP_EXPANDED_SIZE_LIMIT'}
}
function Assert-BackupArchiveCapacity([string]$file){
 # Capacity is checked again after pg_dump; new uploaded references must not be lost.
 if((Get-Item -LiteralPath $file).Length -gt $script:BackupMaxBytes){throw 'BACKUP_ARCHIVE_SIZE_LIMIT'}
 Add-Type -AssemblyName System.IO.Compression.FileSystem
 $zip=[IO.Compression.ZipFile]::OpenRead($file)
 try{
  if($zip.Entries.Count -lt 3 -or $zip.Entries.Count -gt ($script:BackupMaxMediaFiles+3)){throw 'BACKUP_ENTRY_COUNT'}
  $manifest=$zip.GetEntry('manifest.json');if(-not $manifest -or $manifest.Length -gt $script:BackupMaxManifestBytes){throw 'BACKUP_MANIFEST_SIZE_LIMIT'}
  [long]$databaseBytes=0;[long]$mediaBytes=0;[long]$mediaCount=0
  foreach($entry in $zip.Entries){if($entry.FullName -eq 'database.dump'){$databaseBytes=$entry.Length}elseif($entry.FullName.StartsWith('media/') -and $entry.FullName -ne 'media/'){$mediaCount++;$mediaBytes+=$entry.Length};Assert-BackupCapacity $mediaCount $databaseBytes $mediaBytes}
 }finally{$zip.Dispose()}
}
function Get-BackupMediaPlan([string]$root){
 $images=[Collections.Generic.List[IO.FileInfo]]::new();[long]$bytes=0
 if(Test-Path -LiteralPath $root){
  Assert-Local (((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) 'LINKED_MEDIA_ROOT'
  foreach($image in @(Get-ChildItem -LiteralPath $root -File)){
   if($image.Name -match '\.upload-[a-f0-9-]+\.tmp$'){continue}
   Assert-Local ($image.Name -match '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.(png|jpg|jpeg|webp|gif|avif)$' -and $image.Name -notmatch '\.\.' -and ($image.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) 'UNSAFE_MEDIA_FILE'
   $images.Add($image);$bytes+=$image.Length;Assert-BackupCapacity $images.Count 0 $bytes
  }
 }
 return [pscustomobject]@{Images=$images;Bytes=$bytes}
}
