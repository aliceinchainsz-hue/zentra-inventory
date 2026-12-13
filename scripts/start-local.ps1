$ErrorActionPreference='Stop'
$projectRoot=Split-Path -Parent $PSScriptRoot
Push-Location $projectRoot
try {
  if(Test-Path (Join-Path $projectRoot '.local/services.json')){
    & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'stop-local.ps1')
    if($LASTEXITCODE -ne 0){throw 'Önceki uygulama süreçleri güvenle durdurulamadı.'}
  }
  & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'setup-local.ps1')
  if($LASTEXITCODE -ne 0){throw 'Yerel veritabanı hazırlanamadı.'}
  & npm run migrate --prefix apps/api
  if($LASTEXITCODE -ne 0){throw 'Migration başarısız.'}
  & npm run build
  if($LASTEXITCODE -ne 0){throw 'Mağaza derlenemedi.'}
  & npm run build --prefix apps/api
  if($LASTEXITCODE -ne 0){throw 'API derlenemedi.'}
  & npm run build --prefix apps/console
  if($LASTEXITCODE -ne 0){throw 'Yönetim paneli derlenemedi.'}
  $nodePath=(Get-Command node).Source
  $services=@(
    @{name='api';cwd='apps/api';script='apps/api/dist/main.js';extra=@();port=4100},
    @{name='worker';cwd='apps/api';script='apps/api/dist/worker.js';extra=@();port=0},
    @{name='console';cwd='apps/console';script='apps/console/node_modules/next/dist/bin/next';extra=@('start','--hostname','127.0.0.1','--port','3000');port=3000},
    @{name='store';cwd='.';script='node_modules/vite/bin/vite.js';extra=@('preview','--host','127.0.0.1','--port','4173','--strictPort');port=4173}
  )
  $stateFile=Join-Path $projectRoot '.local/services.json'
  $old=@();if(Test-Path $stateFile){$old=@(Get-Content $stateFile -Raw | ConvertFrom-Json)}
  $state=@()
  foreach($service in $services){
    $record=$old | Where-Object name -EQ $service.name | Select-Object -First 1
    $live=if($record){Get-Process -Id $record.pid -ErrorAction SilentlyContinue}else{$null}
    if($live -and $live.StartTime.ToUniversalTime().Ticks -eq $record.startedTicks){$state+=$record;continue}
    if($service.port -and (Get-NetTCPConnection -LocalPort $service.port -State Listen -ErrorAction SilentlyContinue)){throw "$($service.name) için $($service.port) portu dolu. Çalışan önizlemeyi kapatın."}
    $scriptPath=Join-Path $projectRoot $service.script
    $process=Start-Process -FilePath $nodePath -ArgumentList (@("`"$scriptPath`"")+$service.extra) -WorkingDirectory (Join-Path $projectRoot $service.cwd) -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $projectRoot ".local/$($service.name).out.log") -RedirectStandardError (Join-Path $projectRoot ".local/$($service.name).err.log")
    $state+=@{name=$service.name;pid=$process.Id;startedTicks=$process.StartTime.ToUniversalTime().Ticks}
    $state | ConvertTo-Json | Set-Content -LiteralPath $stateFile
  }
  foreach($url in @('http://127.0.0.1:4100/api/health','http://127.0.0.1:3000','http://127.0.0.1:4173/magaza')){
    $ready=$false
    for($attempt=0;$attempt -lt 30;$attempt++){
      try{$response=Invoke-WebRequest $url -TimeoutSec 2; if($response.StatusCode -eq 200){$ready=$true;break}}catch{}
      Start-Sleep -Milliseconds 500
    }
    if(!$ready){throw "Uygulama hazır olmadı: $url. .local klasöründeki ilgili hata kaydını inceleyin."}
  }
  Write-Host 'Yönetim: http://127.0.0.1:3000 | Mağaza: http://127.0.0.1:4173/magaza'
  Write-Host 'İlk kurulum anahtarı: .local/setup-token (kişisel dosya; paylaşmayın).'
}finally{Pop-Location}
