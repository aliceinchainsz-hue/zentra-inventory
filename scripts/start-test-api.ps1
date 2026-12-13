$ErrorActionPreference='Stop'
$projectRoot=Split-Path -Parent $PSScriptRoot
$configFile=Join-Path $projectRoot '.local/test-env.json'
if(!(Test-Path $configFile)){throw 'Önce npm run test:api ile izole test veritabanını oluşturun.'}
Push-Location (Join-Path $projectRoot 'apps/api')
try { & npx tsx src/validate-test-env.ts; if($LASTEXITCODE -ne 0){throw 'Test hedefi doğrulanamadı; migration çalıştırılmadı.'} } finally { Pop-Location }
$testConfig=Get-Content $configFile -Raw | ConvertFrom-Json
if($testConfig.databaseName -notmatch '^zentra_test_[0-9]+$'){throw 'Test veritabanı adı geçersiz.'}
$env:DATABASE_URL=$testConfig.databaseUrl
$env:SETUP_TOKEN_FILE=$testConfig.setupTokenFile
$env:PORT='4101'
$env:TRENDYOL_WRITES_ENABLED='false'
$env:TRENDYOL_ORDER_INGEST_ENABLED='false'
Push-Location (Join-Path $projectRoot 'apps/api')
try{
  & npm run migrate
  if($LASTEXITCODE -ne 0){throw 'Test şeması hazırlanamadı.'}
  & npx tsx src/seed-acceptance.ts
  if($LASTEXITCODE -ne 0){throw 'Test kataloğu hazırlanamadı.'}
  & npm run dev
}finally{Pop-Location;Remove-Item Env:DATABASE_URL,Env:SETUP_TOKEN_FILE,Env:PORT,Env:TRENDYOL_WRITES_ENABLED,Env:TRENDYOL_ORDER_INGEST_ENABLED -ErrorAction SilentlyContinue}
