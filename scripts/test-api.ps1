$ErrorActionPreference='Stop'
$projectRoot=Split-Path -Parent $PSScriptRoot
if($env:ZENTRA_API_SUITE_TARGETS){
 & node (Join-Path $PSScriptRoot 'api-test-suite.mjs') $env:ZENTRA_API_SUITE_TARGETS
 if($LASTEXITCODE -ne 0){throw 'İzole API dosya grupları başarısız.'}
 # The aggregate's later seed/browser stage still uses its own legacy test DB.
 Push-Location (Join-Path $projectRoot 'apps\api')
 try{& npx tsx src/prepare-test.ts;if($LASTEXITCODE -ne 0){throw 'Kabul fixture hazırlığı başarısız.'};& npx tsx src/validate-test-env.ts;if($LASTEXITCODE -ne 0){throw 'Kabul fixture kimliği doğrulanamadı.'};$config=Get-Content (Join-Path $projectRoot '.local\test-env.json') -Raw|ConvertFrom-Json;$env:DATABASE_URL=$config.databaseUrl;& npm run migrate;if($LASTEXITCODE -ne 0){throw 'Kabul fixture migration başarısız.'}}
 finally{Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue;Pop-Location}
 exit 0
}
Push-Location (Join-Path $projectRoot 'apps\api')
try {
  & npx tsx src/prepare-test.ts
  if($LASTEXITCODE -ne 0){throw 'Test veritabanı hazırlanamadı.'}
  & npx tsx src/validate-test-env.ts
  if($LASTEXITCODE -ne 0){throw 'Test hedefi doğrulanamadı; migration çalıştırılmadı.'}
  $testConfig=Get-Content (Join-Path $projectRoot '.local\test-env.json') -Raw | ConvertFrom-Json
  $env:DATABASE_URL=$testConfig.databaseUrl
  $env:SETUP_TOKEN_FILE=$testConfig.setupTokenFile
  $env:ZENTRA_INTEGRATION_TEST='true'
  & npm run migrate
  if($LASTEXITCODE -ne 0){throw 'Test şema kurulumu başarısız.'}
  & npm test
  if($LASTEXITCODE -ne 0){throw 'API testleri başarısız.'}
} finally {
  Remove-Item Env:DATABASE_URL,Env:SETUP_TOKEN_FILE,Env:ZENTRA_INTEGRATION_TEST -ErrorAction SilentlyContinue
  Pop-Location
}
