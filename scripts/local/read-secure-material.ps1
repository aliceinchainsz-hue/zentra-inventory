param([Parameter(Mandatory=$true)][ValidateSet('tls','vault')][string]$Kind,[Parameter(Mandatory=$true)][string]$Path)
$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security.Cryptography.ProtectedData
$plain=$null;$wrapped=$null
try{
 $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;if(-not [Console]::IsOutputRedirected){throw 'SECURE_RUNTIME_PIPE_REQUIRED'}
 $base=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\.local'))
 $allowed=if($Kind -eq 'tls'){@(Join-Path $base 'tls\server-key.dpapi')}else{@((Join-Path $base 'vault\master-key.dpapi'),(Join-Path $base 'vault\recovery\master-key-v1.dpapi'))}
 if([IO.Path]::GetFullPath($Path) -cnotin $allowed){throw 'APPROVED_MATERIAL_PATH_REQUIRED'}
 $item=Get-Item -LiteralPath $Path -Force;if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or $item.Length -gt 32768){throw 'SECURE_MATERIAL_FILE_INVALID'}
 $acl=Get-Acl -LiteralPath $Path;foreach($rule in $acl.Access){if($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -cne $sid){throw 'SECURE_MATERIAL_ACL_INVALID'}}
 $entropy=[Text.Encoding]::UTF8.GetBytes($(if($Kind -eq 'tls'){'ZentraInventory/TLS/v1'}else{'ZentraInventory/Vault/v1'}))
 $wrapped=[IO.File]::ReadAllBytes($Path);$plain=[Security.Cryptography.ProtectedData]::Unprotect($wrapped,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)
 if(($Kind -eq 'vault' -and $plain.Length -ne 32) -or ($Kind -eq 'tls' -and ($plain.Length -lt 1024 -or $plain.Length -gt 8192))){throw 'SECURE_MATERIAL_LENGTH_INVALID'}
 $stream=[Console]::OpenStandardOutput();$stream.Write($plain,0,$plain.Length);$stream.Flush()
}catch{[Console]::Error.WriteLine('SECURE_MATERIAL_UNAVAILABLE');exit 1}
finally{if($plain){[Array]::Clear($plain,0,$plain.Length)};if($wrapped){[Array]::Clear($wrapped,0,$wrapped.Length)}}
