param([ValidateRange(1,30)][int]$WaitSeconds=10)
$ErrorActionPreference='Stop'

# Pure identity/policy checks never read the registry or send a signal.
function Get-ZnServiceDefinitions([string]$ProjectRoot) {
  return @{
    api=@{script=(Join-Path $ProjectRoot 'apps/api/dist/main.js');extra=@()}
    worker=@{script=(Join-Path $ProjectRoot 'apps/api/dist/worker.js');extra=@()}
    console=@{script=(Join-Path $ProjectRoot 'apps/console/node_modules/next/dist/bin/next');extra=@('start','--hostname','127.0.0.1','--port','3000')}
    store=@{script=(Join-Path $ProjectRoot 'node_modules/vite/bin/vite.js');extra=@('preview','--host','127.0.0.1','--port','4173','--strictPort')}
  }
}

function Test-ZnSamePath([object]$Actual,[string]$Expected) {
  if($Actual -isnot [string] -or ![IO.Path]::IsPathFullyQualified($Actual)){return $false}
  try{return [string]::Equals([IO.Path]::GetFullPath($Actual),[IO.Path]::GetFullPath($Expected),[StringComparison]::OrdinalIgnoreCase)}catch{return $false}
}

function Get-ZnNodeExecutable {
  $applications=@(Get-Command node -CommandType Application -ErrorAction Stop)
  if(!$applications.Count){throw 'Node çalıştırılabilir dosyası bulunamadı; hiçbir sinyal gönderilmedi.'}
  $nodeSource=$applications[0].Source
  if($nodeSource -isnot [string] -or ![IO.Path]::IsPathFullyQualified($nodeSource) -or [IO.Path]::GetFileName($nodeSource) -ine 'node.exe'){throw 'Tek ve mutlak Node çalıştırılabilir dosyası doğrulanamadı; hiçbir sinyal gönderilmedi.'}
  $nodeItem=Get-Item -LiteralPath $nodeSource -Force -ErrorAction Stop
  if(!$nodeItem -or $nodeItem.PSIsContainer -or ($nodeItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or !(Test-ZnSamePath $nodeItem.FullName $nodeSource)){throw 'Gerçek Node çalıştırılabilir dosyası doğrulanamadı; hiçbir sinyal gönderilmedi.'}
  return [IO.Path]::GetFullPath($nodeSource)
}

function Get-ZnRecordError([object]$Record,[hashtable]$Services) {
  if($Record -isnot [pscustomobject]){return 'Süreç kaydı nesne değil.'}
  $fields=@($Record.PSObject.Properties.Name)
  if($fields.Count -ne 3 -or @($fields | Where-Object {$_ -cnotin @('name','pid','startedTicks')}).Count){return 'Süreç kaydı alanları geçersiz.'}
  if($Record.name -isnot [string] -or $Record.name -cnotin @('api','worker','console','store') -or !$Services.ContainsKey($Record.name)){return 'Uygulama adı tanınmıyor.'}
  if(($Record.pid -isnot [int] -and $Record.pid -isnot [long]) -or $Record.pid -le 0 -or $Record.pid -gt [int]::MaxValue){return 'Süreç kimliği geçersiz.'}
  if(($Record.startedTicks -isnot [int] -and $Record.startedTicks -isnot [long]) -or $Record.startedTicks -le 0 -or $Record.startedTicks -gt [DateTime]::MaxValue.Ticks){return 'Süreç başlangıç kimliği geçersiz.'}
  return $null
}

function Get-ZnIdentityError([object]$Record,[object]$Snapshot,[hashtable]$Service,[string]$NodePath,[string]$OwnerSid) {
  if(!$Snapshot -or $Snapshot.pid -ne $Record.pid -or $Snapshot.startedTicks -ne $Record.startedTicks){return 'Süreç başlangıç kimliği eşleşmiyor.'}
  if($Snapshot.ownerSid -isnot [string] -or ![string]::Equals($Snapshot.ownerSid,$OwnerSid,[StringComparison]::Ordinal)){return 'Süreç sahibi eşleşmiyor.'}
  if($Snapshot.name -ine 'node.exe' -or !(Test-ZnSamePath $Snapshot.executablePath $NodePath)){return 'Çalıştırılabilir dosya eşleşmiyor.'}
  $command=@($Snapshot.commandArguments)
  if($command.Count -ne (2+@($Service.extra).Count) -or !(Test-ZnSamePath $command[0] $NodePath) -or !(Test-ZnSamePath $command[1] $Service.script)){return 'Uygulama komutu eşleşmiyor.'}
  for($index=0;$index -lt @($Service.extra).Count;$index++){
    if(![string]::Equals([string]$command[$index+2],[string]$Service.extra[$index],[StringComparison]::Ordinal)){return 'Uygulama komut seçenekleri eşleşmiyor.'}
  }
  return $null
}

function Test-ZnConsoleMembership([uint32[]]$Members,[uint32]$TargetPid,[uint32]$HelperPid,[uint32[]]$VerifiedPids,[uint32[]]$InterruptedPids=@()) {
  if(!$Members.Count -or $Members.Count -gt 64 -or $Members -contains 0 -or @($Members | Sort-Object -Unique).Count -ne $Members.Count){return $false}
  if($Members -notcontains $TargetPid -or $Members -notcontains $HelperPid -or $VerifiedPids -notcontains $TargetPid){return $false}
  $allowed=@($VerifiedPids)+@($HelperPid)
  return @($Members | Where-Object {$_ -notin $allowed -or ($_ -ne $HelperPid -and $_ -in $InterruptedPids)}).Count -eq 0
}

function Get-ZnExitStatus([object]$State) {
  if($State.state -eq 'absent'){return [pscustomobject]@{status='stopped-after-interrupt';reason='Konsol Ctrl+C sonrası kapandığı doğrulandı.'}}
  return [pscustomobject]@{status='unconfirmed';reason=if($State.state -eq 'verified'){'Bekleme süresinde kapanmadı; ek sinyal gönderilmedi.'}else{$State.reason}}
}

function Test-ZnDedicatedFileHost([string[]]$CommandArguments,[string]$ScriptPath) {
  if(@($CommandArguments | Where-Object {$_ -imatch '^-(noe|c($|ommand)|e($|c$|ncodedcommand))'}).Count){return $false}
  $filePositions=@(for($index=0;$index -lt $CommandArguments.Count;$index++){if($CommandArguments[$index] -ieq '-File'){$index}})
  if($filePositions.Count -ne 1 -or $filePositions[0]+1 -ge $CommandArguments.Count){return $false}
  try{return [string]::Equals([IO.Path]::GetFullPath($CommandArguments[$filePositions[0]+1]),[IO.Path]::GetFullPath($ScriptPath),[StringComparison]::OrdinalIgnoreCase)}catch{return $false}
}

function Test-ZnMissingProcessFailure([Exception]$Failure) {
    $candidate=$Failure
    while($candidate.InnerException){$candidate=$candidate.InnerException}
    return $candidate -is [ArgumentException]
}

function Get-ZnLiveProcess([int]$ProcessId) {
  try {return [Diagnostics.Process]::GetProcessById($ProcessId)}
  catch {
    if(Test-ZnMissingProcessFailure $_.Exception){return $null}
    throw
  }
}

function Get-ZnProcessState([object]$Record,[hashtable]$Services,[string]$NodePath,[string]$OwnerSid) {
  $live=$null;$again=$null
  try {
    $live=Get-ZnLiveProcess $Record.pid
    if(!$live){return [pscustomobject]@{state='absent';reason='Süreç zaten kapalı.'}}
    $ticks=$live.StartTime.ToUniversalTime().Ticks
    if($ticks -ne $Record.startedTicks){return [pscustomobject]@{state='unconfirmed';reason='PID başka bir başlangıç kimliğiyle kullanılıyor.'}}
    $details=Get-CimInstance Win32_Process -Filter "ProcessId=$($Record.pid)" -OperationTimeoutSec 2
    if(!$details){return [pscustomobject]@{state='unconfirmed';reason='Süreç ayrıntıları doğrulanamadı.'}}
    $owner=Invoke-CimMethod -InputObject $details -MethodName GetOwnerSid -OperationTimeoutSec 2
    if($owner.ReturnValue -ne 0){return [pscustomobject]@{state='unconfirmed';reason='Süreç sahibi okunamadı.'}}
    $command=[ZnLocalConsoleControl]::SplitCommandLine($details.CommandLine)
    $again=Get-ZnLiveProcess $Record.pid
    if(!$again){return [pscustomobject]@{state='absent';reason='Süreç doğrulama sırasında kapandı.'}}
    $snapshot=[pscustomobject]@{pid=$details.ProcessId;startedTicks=$again.StartTime.ToUniversalTime().Ticks;ownerSid=$owner.Sid;name=$details.Name;executablePath=$details.ExecutablePath;commandArguments=$command}
    $reason=Get-ZnIdentityError $Record $snapshot $Services[$Record.name] $NodePath $OwnerSid
    if($reason){return [pscustomobject]@{state='unconfirmed';reason=$reason}}
    return [pscustomobject]@{state='verified';reason=$null}
  } catch {return [pscustomobject]@{state='unconfirmed';reason='Süreç kimliği güvenle doğrulanamadı.'}}
  finally {if($live){$live.Dispose()};if($again){$again.Dispose()}}
}

function Get-ZnConsoleMembers {
  $buffer=New-Object uint32[] 64
  $count=[ZnLocalConsoleControl]::GetConsoleProcessList($buffer,64)
  if(!$count -or $count -gt 64){throw 'Konsol üyeleri tam olarak okunamadı.'}
  return @($buffer[0..($count-1)])
}

function Get-ZnVerifiedPids([object[]]$Records,[hashtable]$Services,[string]$NodePath,[string]$OwnerSid) {
  foreach($record in $Records){$state=Get-ZnProcessState $record $Services $NodePath $OwnerSid;if($state.state -eq 'verified'){[uint32]$record.pid}}
}

function Wait-ZnRecordedExit([object]$Record,[int]$Seconds) {
  $timer=[Diagnostics.Stopwatch]::StartNew()
  while($timer.Elapsed.TotalSeconds -lt $Seconds){
    $live=$null
    try{$live=Get-ZnLiveProcess $Record.pid;if(!$live -or $live.StartTime.ToUniversalTime().Ticks -ne $Record.startedTicks){return}}catch{return}
    finally{if($live){$live.Dispose()}}
    Start-Sleep -Milliseconds 100
  }
}

function Get-ZnStateHash([string]$Path) {
  return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([IO.File]::ReadAllBytes($Path)))
}

$znProjectRoot=Split-Path -Parent $PSScriptRoot
$znStateFile=Join-Path $znProjectRoot '.local/services.json'
if(!(Test-Path -LiteralPath $znStateFile -PathType Leaf)){Write-Host 'Kaydedilmiş yerel uygulama süreci yok.';exit 0}
if($MyInvocation.InvocationName -eq '.' -or !(Test-ZnDedicatedFileHost ([Environment]::GetCommandLineArgs()) $PSCommandPath)){
  throw 'Durdurma aracını ayrı bir oturumda çalıştırın: pwsh -NoProfile -File scripts/stop-local.ps1'
}
$znInitialStateHash=Get-ZnStateHash $znStateFile
$znRecords=@(Get-Content -LiteralPath $znStateFile -Raw | ConvertFrom-Json)
$znServices=Get-ZnServiceDefinitions $znProjectRoot
if($znRecords.Count -gt 4){throw 'Beklenmeyen sayıda süreç kaydı var; hiçbir sinyal gönderilmedi.'}
foreach($znRecord in $znRecords){$znRecordError=Get-ZnRecordError $znRecord $znServices;if($znRecordError){throw $znRecordError}}
if(@($znRecords | Group-Object name | Where-Object Count -GT 1).Count -or @($znRecords | Group-Object pid | Where-Object Count -GT 1).Count){throw 'Tekrarlanan süreç kayıtları var; hiçbir sinyal gönderilmedi.'}
if(!$znRecords.Count){Write-Host 'Kaydedilmiş yerel uygulama süreci yok.';exit 0}
$znNodePath=Get-ZnNodeExecutable
$znOwnerSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$znHelperPid=[uint32]$PID

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class ZnLocalConsoleControl {
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint processId);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint processGroupId);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern uint GetConsoleProcessList([Out] uint[] processes, uint count);
 [DllImport("shell32.dll", SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)] private static extern IntPtr CommandLineToArgvW(string commandLine, out int count);
 [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr memory);
 public static string[] SplitCommandLine(string commandLine) {
  if (String.IsNullOrWhiteSpace(commandLine)) throw new ArgumentException("Missing command line");
  int count;
  IntPtr memory=CommandLineToArgvW(commandLine,out count);
  if (memory==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
  try {
   var args=new string[count];
   for (int i=0;i<count;i++) args[i]=Marshal.PtrToStringUni(Marshal.ReadIntPtr(memory,i*IntPtr.Size));
   return args;
  } finally { LocalFree(memory); }
 }
}
'@

$znResults=@()
$znInterruptedPids=@{}
foreach($znRecord in ($znRecords | Sort-Object @{Expression={if($_.name -eq 'worker'){0}else{1}}})){
  $znState=Get-ZnProcessState $znRecord $znServices $znNodePath $znOwnerSid
  if($znState.state -eq 'absent'){$znResults+=[pscustomobject]@{name=$znRecord.name;pid=$znRecord.pid;status='already-stopped';reason=$znState.reason};continue}
  if($znState.state -ne 'verified'){$znResults+=[pscustomobject]@{name=$znRecord.name;pid=$znRecord.pid;status='unconfirmed';reason=$znState.reason};continue}
  if($znInterruptedPids.ContainsKey([uint32]$znRecord.pid)){
    Wait-ZnRecordedExit $znRecord $WaitSeconds
    $znExit=Get-ZnExitStatus (Get-ZnProcessState $znRecord $znServices $znNodePath $znOwnerSid)
    $znResults+=[pscustomobject]@{name=$znRecord.name;pid=$znRecord.pid;status=$znExit.status;reason=$znExit.reason}
    continue
  }
  try {
    [void][ZnLocalConsoleControl]::FreeConsole()
    if(![ZnLocalConsoleControl]::AttachConsole([uint32]$znRecord.pid)){throw "Konsola bağlanılamadı (Windows hata kodu $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))."}
    if(![ZnLocalConsoleControl]::SetConsoleCtrlHandler([IntPtr]::Zero,$true)){throw 'Durdurma yardımcısının konsol işleyicisi hazırlanamadı; sinyal gönderilmedi.'}
    $znMembers=@(Get-ZnConsoleMembers)
    $znVerified=@(Get-ZnVerifiedPids $znRecords $znServices $znNodePath $znOwnerSid)
    if(!(Test-ZnConsoleMembership $znMembers $znRecord.pid $znHelperPid $znVerified @($znInterruptedPids.Keys))){throw 'Konsolda doğrulanmamış veya daha önce kesme gönderilmiş bir süreç var; sinyal gönderilmedi.'}
    $znRecheckedMembers=@(Get-ZnConsoleMembers)
    $znVerifiedAgain=@(Get-ZnVerifiedPids $znRecords $znServices $znNodePath $znOwnerSid)
    if(@(Compare-Object ($znMembers | Sort-Object) ($znRecheckedMembers | Sort-Object)).Count -or !(Test-ZnConsoleMembership $znRecheckedMembers $znRecord.pid $znHelperPid $znVerifiedAgain @($znInterruptedPids.Keys))){throw 'Konsol kimlikleri değişti; sinyal gönderilmedi.'}
    if((Get-ZnStateHash $znStateFile) -ne $znInitialStateHash){throw 'Süreç kayıt dosyası değişti; sinyal gönderilmedi.'}
    # At most one attempt per recorded process, including services sharing a console.
    # Even an ambiguous failed native call must not cause a second interrupt.
    foreach($znMember in $znRecheckedMembers){if($znMember -ne $znHelperPid){$znInterruptedPids[[uint32]$znMember]=$true}}
    if(![ZnLocalConsoleControl]::GenerateConsoleCtrlEvent(0,0)){throw "Konsol kesme sinyali gönderilemedi (Windows hata kodu $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))."}
    [void][ZnLocalConsoleControl]::FreeConsole()
    Wait-ZnRecordedExit $znRecord $WaitSeconds
    $znExit=Get-ZnExitStatus (Get-ZnProcessState $znRecord $znServices $znNodePath $znOwnerSid)
    $znResults+=[pscustomobject]@{name=$znRecord.name;pid=$znRecord.pid;status=$znExit.status;reason=$znExit.reason}
  } catch {$znResults+=[pscustomobject]@{name=$znRecord.name;pid=$znRecord.pid;status='unconfirmed';reason=$_.Exception.Message}}
  finally {[void][ZnLocalConsoleControl]::FreeConsole()}
}

foreach($znResult in $znResults){Write-Host "$($znResult.name) (PID $($znResult.pid)): $($znResult.status) — $($znResult.reason)"}
if((Get-ZnStateHash $znStateFile) -ne $znInitialStateHash){throw 'Süreç kayıt dosyası işlem sırasında değişti. Güncel kayıtlar korundu; kapanış doğrulanamadı.'}
if(@($znResults | Where-Object status -EQ 'unconfirmed').Count){throw 'Bazı uygulama süreçlerinin güvenli kapanışı doğrulanamadı. Kayıt dosyası korundu; yeniden başlatmadan önce kayıt ve konsol kimliklerini inceleyin.'}
Write-Host 'Kayıtlı uygulama süreçlerinin kapandığı doğrulandı. Süreç kayıtları, PostgreSQL ve kalıcı veriler korunuyor.'
