param([ValidatePattern('^zentra(_test_[0-9]+)?$')][string]$DatabaseName='zentra')
$ErrorActionPreference='Stop'
$projectRoot=Split-Path -Parent $PSScriptRoot
$localRoot=Join-Path $projectRoot '.local'
$backupRoot=Join-Path $localRoot 'backups'
New-Item -ItemType Directory -Force -Path $backupRoot | Out-Null
$backupFile=Join-Path $backupRoot ($DatabaseName+'-'+(Get-Date -Format 'yyyyMMdd-HHmmssfff')+'-'+[guid]::NewGuid().ToString('N')+'.dump')
$partialFile="$backupFile.partial"
$env:PGPASSWORD=[IO.File]::ReadAllText((Join-Path $localRoot 'database-password')).Trim()
try{
 & (Join-Path $localRoot 'pgsql/bin/pg_dump.exe') -h 127.0.0.1 -p 54329 -U zentra -d $DatabaseName -Fc -f $partialFile
 if($LASTEXITCODE -ne 0){throw 'Yedekleme başarısız.'}
 $digest=(Get-FileHash -LiteralPath $partialFile -Algorithm SHA256).Hash
 @{format=1;database=$DatabaseName;createdAt=(Get-Date).ToUniversalTime().ToString('o');sha256=$digest;file=(Split-Path -Leaf $backupFile)} | ConvertTo-Json | Set-Content -LiteralPath "$backupFile.json.partial"
 Move-Item -LiteralPath $partialFile -Destination $backupFile -ErrorAction Stop
 Move-Item -LiteralPath "$backupFile.json.partial" -Destination "$backupFile.json" -ErrorAction Stop
 Write-Host "Yerel yedek hazır: $backupFile"
}finally{Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue}
