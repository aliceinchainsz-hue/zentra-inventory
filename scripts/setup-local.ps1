$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$localRoot = Join-Path $projectRoot '.local'
New-Item -ItemType Directory -Force -Path $localRoot | Out-Null
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
& icacls $localRoot /inheritance:r /grant:r "${identity}:(OI)(CI)F" | Out-Null
$archive = Join-Path $localRoot 'postgres.zip'
$pgBin = Join-Path $localRoot 'pgsql\bin'
if (!(Test-Path (Join-Path $pgBin 'postgres.exe'))) {
  if (!(Test-Path $archive)) {
    Write-Host 'Resmi PostgreSQL/EDB Windows paketi indiriliyor.'
    Invoke-WebRequest 'https://sbp.enterprisedb.com/getfile.jsp?fileid=1260609' -OutFile $archive
  }
  Write-Host 'Yerel PostgreSQL dosyaları açılıyor.'
  & tar -xf $archive -C $localRoot
  if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL arşivi açılamadı.' }
}
$dataDir = Join-Path $localRoot 'pgdata'
$passwordFile = Join-Path $localRoot 'database-password'
if (!(Test-Path $passwordFile)) {
  $bytes = [byte[]]::new(32)
  [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  [IO.File]::WriteAllText($passwordFile,[Convert]::ToHexString($bytes))
}
$databasePassword = [IO.File]::ReadAllText($passwordFile).Trim()
if (!(Test-Path (Join-Path $dataDir 'PG_VERSION'))) {
  & (Join-Path $pgBin 'initdb.exe') -D $dataDir -U zentra --pwfile=$passwordFile --auth=scram-sha-256 --encoding=UTF8 --locale=C
  if ($LASTEXITCODE -ne 0) { throw 'Veritabanı başlangıcı başarısız.' }
}
& (Join-Path $pgBin 'pg_ctl.exe') -D $dataDir status *> $null
if ($LASTEXITCODE -ne 0) {
  $pgProcess = Start-Process -FilePath (Join-Path $pgBin 'pg_ctl.exe') -ArgumentList @('-D',"`"$dataDir`"",'-l',"`"$(Join-Path $localRoot 'postgres.log')`"",'-o','"-h 127.0.0.1 -p 54329"','start','-w') -WindowStyle Hidden -PassThru
  if (!$pgProcess.WaitForExit(60000)) { throw 'PostgreSQL başlatma süresi aşıldı; .local/postgres.log dosyasını inceleyin.' }
  if ($pgProcess.ExitCode -ne 0) { throw 'Yerel PostgreSQL başlatılamadı.' }
}
$env:PGPASSWORD = $databasePassword
try {
  $exists = & (Join-Path $pgBin 'psql.exe') -h 127.0.0.1 -p 54329 -U zentra -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='zentra'"
  if ($exists -ne '1') {
    & (Join-Path $pgBin 'createdb.exe') -h 127.0.0.1 -p 54329 -U zentra zentra
    if ($LASTEXITCODE -ne 0) { throw 'Uygulama veritabanı oluşturulamadı.' }
  }
} finally { Remove-Item Env:PGPASSWORD }
$envFile = Join-Path $projectRoot 'apps\api\.env'
if (!(Test-Path $envFile)) {
  [IO.File]::WriteAllText($envFile,"NODE_ENV=development`nDATABASE_URL=postgresql://zentra:${databasePassword}@127.0.0.1:54329/zentra`nPAYMENT_MODE=test`nTRENDYOL_WRITES_ENABLED=false`n")
  & icacls $envFile /inheritance:r /grant:r "${identity}:F" | Out-Null
}
$setupFile = Join-Path $localRoot 'setup-token'
if (!(Test-Path $setupFile)) {
  $tokenBytes=[byte[]]::new(32)
  [Security.Cryptography.RandomNumberGenerator]::Fill($tokenBytes)
  [IO.File]::WriteAllText($setupFile,[Convert]::ToHexString($tokenBytes))
}
Write-Host 'Yerel PostgreSQL hazır (127.0.0.1:54329). Anahtarlar ekrana yazılmadı.'
