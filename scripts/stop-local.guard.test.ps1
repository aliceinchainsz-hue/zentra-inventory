$ErrorActionPreference='Stop'
$sourcePath=Join-Path $PSScriptRoot 'stop-local.ps1'
$tokens=$null;$parseErrors=$null
$sourceAst=[Management.Automation.Language.Parser]::ParseFile($sourcePath,[ref]$tokens,[ref]$parseErrors)
if($parseErrors.Count){throw 'Durdurma kaynağı sözdizimi hatası içeriyor.'}

# Compile only the eight pure policy functions. Do not invoke the script body,
# registry readers, CIM/process probes, native console code or the wait helper.
# Discovery is compiled separately and invoked only with mocked command/filesystem readers.
$pureNames=@('Get-ZnServiceDefinitions','Test-ZnSamePath','Get-ZnRecordError','Get-ZnIdentityError','Test-ZnConsoleMembership','Test-ZnDedicatedFileHost','Get-ZnExitStatus','Test-ZnMissingProcessFailure')
foreach($name in $pureNames){
  $definitions=@($sourceAst.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $name},$true))
  if($definitions.Count -ne 1){throw "Saf politika işlevi bulunamadı: $name"}
  . ([ScriptBlock]::Create($definitions[0].Extent.Text))
}
$script:checked=0
function Assert-Guard([bool]$Condition,[string]$Label){if(!$Condition){throw "Guard başarısız: $Label"};$script:checked++}
$project='C:\zentra-guard-fixture'
$nodePath='C:\Program Files\nodejs\node.exe'
$ownerSid='S-1-5-21-1-2-3-1001'
$services=Get-ZnServiceDefinitions $project
$record=[pscustomobject]@{name='api';pid=[int]12000;startedTicks=[long]638948000000000001}
function New-IdentityFixture([hashtable]$Change=@{}){
  $values=@{pid=[int]12000;startedTicks=[long]638948000000000001;ownerSid=$ownerSid;name='node.exe';executablePath=$nodePath;commandArguments=@($nodePath,$services.api.script)}
  foreach($key in $Change.Keys){$values[$key]=$Change[$key]}
  return [pscustomobject]$values
}

Assert-Guard ($null -eq (Get-ZnRecordError $record $services)) 'Expected registry shape accepted'
foreach($invalid in @(
  [pscustomobject]@{name='unknown';pid=12000;startedTicks=[long]638948000000000001},
  [pscustomobject]@{name='API';pid=12000;startedTicks=[long]638948000000000001},
  [pscustomobject]@{name='api';pid='12000';startedTicks=[long]638948000000000001},
  [pscustomobject]@{name='api';pid=-1;startedTicks=[long]638948000000000001},
  [pscustomobject]@{name='api';pid=12000;startedTicks=[double]638948000000000001},
  [pscustomobject]@{name='api';pid=12000;startedTicks=0},
  [pscustomobject]@{name='api';pid=12000;startedTicks=[long]638948000000000001;owner='invented'}
)){Assert-Guard ($null -ne (Get-ZnRecordError $invalid $services)) 'Malformed/unknown registry identity rejected'}

Assert-Guard ($null -eq (Get-ZnIdentityError $record (New-IdentityFixture) $services.api $nodePath $ownerSid)) 'Exact owner/source/start identity accepted'
foreach($change in @(
  @{pid=12001},@{startedTicks=[long]638948000000000002},@{ownerSid='S-1-5-21-1-2-3-9999'},@{ownerSid=$null},
  @{name='pwsh.exe'},@{executablePath='C:\other\node.exe'},
  @{commandArguments=@($nodePath,'C:\zentra-guard-fixture-other\apps\api\dist\main.js')},
  @{commandArguments=@($nodePath,'C:\other\main.js',$project)},
  @{commandArguments=@($nodePath,'apps\api\dist\main.js')},
  @{commandArguments=@($nodePath,$services.worker.script)},
  @{commandArguments=@($nodePath,$services.api.script,'--unexpected')}
)){Assert-Guard ($null -ne (Get-ZnIdentityError $record (New-IdentityFixture $change) $services.api $nodePath $ownerSid)) 'Wrong owner/PID/start/source/argument identity rejected'}

$consoleRecord=[pscustomobject]@{name='console';pid=12000;startedTicks=[long]638948000000000001}
$consoleCommand=@($nodePath,$services.console.script)+@($services.console.extra)
Assert-Guard ($null -eq (Get-ZnIdentityError $consoleRecord (New-IdentityFixture @{commandArguments=$consoleCommand}) $services.console $nodePath $ownerSid)) 'Exact console launch command accepted'
$wrongPort=@($consoleCommand);$wrongPort[-1]='3001'
Assert-Guard ($null -ne (Get-ZnIdentityError $consoleRecord (New-IdentityFixture @{commandArguments=$wrongPort}) $services.console $nodePath $ownerSid)) 'Changed console port rejected'
$storeRecord=[pscustomobject]@{name='store';pid=12000;startedTicks=[long]638948000000000001}
$storeCommand=@($nodePath,$services.store.script)+@($services.store.extra)
Assert-Guard ($null -eq (Get-ZnIdentityError $storeRecord (New-IdentityFixture @{commandArguments=$storeCommand}) $services.store $nodePath $ownerSid)) 'Exact store launch command accepted'
Assert-Guard ($null -ne (Get-ZnIdentityError $storeRecord (New-IdentityFixture @{commandArguments=@($storeCommand[0..($storeCommand.Count-2)])}) $services.store $nodePath $ownerSid)) 'Missing strict-port flag rejected'

Assert-Guard (Test-ZnConsoleMembership @(12000,19000) 12000 19000 @(12000)) 'Verified target/helper console accepted'
Assert-Guard (Test-ZnConsoleMembership @(12000,12001,19000) 12000 19000 @(12000,12001)) 'Only verified recorded shared members accepted'
foreach($members in @(@(),@(19000),@(12000),@(12000,19000,99999),@(12000,19000,0),@(12000,19000,12000))){Assert-Guard (!(Test-ZnConsoleMembership $members 12000 19000 @(12000))) 'Incomplete/unknown/duplicate console membership rejected'}
Assert-Guard (!(Test-ZnConsoleMembership @(12000,19000) 12000 19000 @())) 'Unverified target rejected'
Assert-Guard (!(Test-ZnConsoleMembership @(12000,12001,19000) 12001 19000 @(12000,12001) @(12000))) 'Shared console never repeats interrupt on a prior member'
Assert-Guard (!(Test-ZnConsoleMembership @(12000,19000) 12000 19000 @(12000) @(12000))) 'Same target never receives another interrupt attempt'
Assert-Guard (!(Test-ZnConsoleMembership @((1..65)) 1 2 @((1..65)))) 'Oversized console fails closed'

$file=Join-Path $project 'scripts/stop-local.ps1'
Assert-Guard (Test-ZnDedicatedFileHost @('pwsh.exe','-NoProfile','-File',$file) $file) 'Dedicated File host accepted'
Assert-Guard (!(Test-ZnDedicatedFileHost @('pwsh.exe','-Command',$file) $file)) 'Interactive/Command host rejected'
Assert-Guard (!(Test-ZnDedicatedFileHost @('pwsh.exe','-File','C:\other\stop-local.ps1') $file)) 'Another script host rejected'
Assert-Guard (!(Test-ZnDedicatedFileHost @('pwsh.exe','-File',$file,'-File',$file) $file)) 'Ambiguous File host rejected'
Assert-Guard (!(Test-ZnDedicatedFileHost @('pwsh.exe','-NoExit','-File',$file) $file)) 'Persistent interactive helper rejected'
Assert-Guard (!(Test-ZnDedicatedFileHost @('pwsh.exe','-NoEx','-File',$file) $file)) 'Abbreviated persistent interactive helper rejected'
Assert-Guard (!(Test-ZnDedicatedFileHost @('pwsh.exe','-Command','fixture','-File',$file) $file)) 'Mixed Command/File host rejected'

Assert-Guard ((Get-ZnExitStatus ([pscustomobject]@{state='absent';reason='gone'})).status -eq 'stopped-after-interrupt') 'Only observed absence confirms shutdown'
Assert-Guard ((Get-ZnExitStatus ([pscustomobject]@{state='verified';reason=$null})).status -eq 'unconfirmed') 'Live same-identity process remains unconfirmed'
Assert-Guard ((Get-ZnExitStatus ([pscustomobject]@{state='unconfirmed';reason='PID reused'})).status -eq 'unconfirmed') 'Reused or unreadable identity never counts as stopped'
Assert-Guard (Test-ZnMissingProcessFailure ([ArgumentException]::new('Missing process'))) 'Only missing-PID exception confirms absence'
Assert-Guard (Test-ZnMissingProcessFailure ([Exception]::new('Wrapped',[ArgumentException]::new('Missing process')))) 'Wrapped missing-PID exception is recognized'
Assert-Guard (!(Test-ZnMissingProcessFailure ([ComponentModel.Win32Exception]::new(5)))) 'Access denial does not count as process absence'
Assert-Guard (!(Test-ZnMissingProcessFailure ([InvalidOperationException]::new('Unreadable')))) 'Probe failure does not count as process absence'

$forbidden=@('Stop-Process','taskkill','taskkill.exe','kill','tskill','tskill.exe','Remove-Item','Set-Content','Move-Item')
$commands=@($sourceAst.FindAll({param($node) $node -is [Management.Automation.Language.CommandAst]},$true) | ForEach-Object {$_.GetCommandName()})
Assert-Guard (!@($commands | Where-Object {$_ -in $forbidden}).Count) 'No termination or registry-removal/rewrite command exists'
$source=[IO.File]::ReadAllText($sourcePath)
Assert-Guard ($source -notmatch 'TerminateProcess|\.Kill\s*\(|CTRL_BREAK_EVENT|GenerateConsoleCtrlEvent\(1') 'No native force or break-event fallback exists'
Assert-Guard (@($sourceAst.FindAll({param($node) $node -is [Management.Automation.Language.InvokeMemberExpressionAst] -and $node.Member.Extent.Text -eq 'GenerateConsoleCtrlEvent'},$true)).Count -eq 1) 'Only one guarded Ctrl+C call site exists'

# Compile only the discovery function definition. These two mocks never resolve
# real commands, read executable files, inspect processes or invoke the body.
$nodeDefinitions=@($sourceAst.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq 'Get-ZnNodeExecutable'},$true))
Assert-Guard ($nodeDefinitions.Count -eq 1) 'One independently testable Node discovery function exists'
. ([ScriptBlock]::Create($nodeDefinitions[0].Extent.Text))
$script:nhDiscoveryApplications=@()
$script:nhDiscoveryItem=$null
$script:nhDiscoveryMissing=$false
$script:nhDiscoveryCalls=@()
function Get-Command {
  param([string]$Name,[object]$CommandType,[object]$ErrorAction)
  if($Name -cne 'node' -or [string]$CommandType -cne 'Application' -or [string]$ErrorAction -cne 'Stop'){throw 'Unexpected mock command discovery.'}
  $script:nhDiscoveryCalls+=@{kind='command';name=$Name}
  return $script:nhDiscoveryApplications
}
function Get-Item {
  param([string]$LiteralPath,[switch]$Force,[object]$ErrorAction)
  if(!$Force -or [string]$ErrorAction -cne 'Stop'){throw 'Unexpected mock file discovery.'}
  $script:nhDiscoveryCalls+=@{kind='file';path=$LiteralPath}
  if($script:nhDiscoveryMissing){throw 'Mock executable does not exist.'}
  return $script:nhDiscoveryItem
}
function Set-NodeDiscoveryFixture([object[]]$Applications,[object]$Item,[bool]$Missing=$false) {
  $script:nhDiscoveryApplications=$Applications;$script:nhDiscoveryItem=$Item;$script:nhDiscoveryMissing=$Missing;$script:nhDiscoveryCalls=@()
}
function Test-NodeDiscoveryRefused {
  try { [void](Get-ZnNodeExecutable);return $false } catch {return $true}
}
$firstNode='C:\Program Files\nodejs\node.exe'
$secondNode='C:\Other installation\node.exe'
$nativeItem=[pscustomobject]@{FullName=$firstNode;PSIsContainer=$false;Attributes=[IO.FileAttributes]::Normal}
Set-NodeDiscoveryFixture @([pscustomobject]@{Source=$firstNode},[pscustomobject]@{Source=$secondNode}) $nativeItem
$selected=Get-ZnNodeExecutable
Assert-Guard ($selected -is [string] -and $selected -ceq $firstNode) 'Multiple installed Node matches select exactly the first native executable'
Assert-Guard ($script:nhDiscoveryCalls.Count -eq 2 -and $script:nhDiscoveryCalls[1].path -ceq $firstNode) 'Only the selected exact native executable is checked'
Assert-Guard ($null -eq (Get-ZnIdentityError $record (New-IdentityFixture) $services.api $selected $ownerSid)) 'Discovered first executable matches the recorded service identity'
Set-NodeDiscoveryFixture @() $nativeItem
Assert-Guard (Test-NodeDiscoveryRefused) 'Empty native discovery refuses before any signal'
foreach($invalidSource in @($null,'','node.exe','C:node.exe','C:\Program Files\nodejs\node.cmd','C:\Program Files\nodejs\other.exe',@($firstNode,$secondNode),123)) {
  Set-NodeDiscoveryFixture @([pscustomobject]@{Source=$invalidSource},[pscustomobject]@{Source=$firstNode}) $nativeItem
  Assert-Guard (Test-NodeDiscoveryRefused) 'Malformed relative nonnative or multivalued first source refuses rather than falling back'
  Assert-Guard ($script:nhDiscoveryCalls.Count -eq 1) 'Invalid first source never reaches filesystem probing'
}
foreach($invalidItem in @($null,[pscustomobject]@{FullName=$firstNode;PSIsContainer=$true;Attributes=[IO.FileAttributes]::Directory},[pscustomobject]@{FullName=$firstNode;PSIsContainer=$false;Attributes=[IO.FileAttributes]::ReparsePoint},[pscustomobject]@{FullName=$secondNode;PSIsContainer=$false;Attributes=[IO.FileAttributes]::Normal},[pscustomobject]@{FullName='node.exe';PSIsContainer=$false;Attributes=[IO.FileAttributes]::Normal})) {
  Set-NodeDiscoveryFixture @([pscustomobject]@{Source=$firstNode}) $invalidItem
  Assert-Guard (Test-NodeDiscoveryRefused) 'Missing directory linked or mismatched native file refuses discovery'
}
Set-NodeDiscoveryFixture @([pscustomobject]@{Source=$firstNode}) $nativeItem $true
Assert-Guard (Test-NodeDiscoveryRefused) 'Executable filesystem error refuses discovery'
[pscustomobject]@{guardChecks=$script:checked;processSignals=0;registryReads=0;processProbes=0;databaseOperations=0} | ConvertTo-Json -Compress
