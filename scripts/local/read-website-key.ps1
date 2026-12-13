param([Parameter(Mandatory=$true)][string]$ProfileFile,[Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{64}$')][string]$ExpectedProfileSha256)
$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security.Cryptography.ProtectedData
$wrapped=$null;$plain=$null;$profileBytes=$null;$entropy=$null
try{
 $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
 if(-not [Console]::IsOutputRedirected){throw 'WEBSITE_CURRENT_USER_PIPE_REQUIRED'}
 $profilePath=[IO.Path]::GetFullPath($ProfileFile);$base=Split-Path -Parent $profilePath
 $profileBytes=[IO.File]::ReadAllBytes($profilePath);$actual=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($profileBytes)).ToLowerInvariant()
 if($actual -cne $ExpectedProfileSha256){throw 'WEBSITE_PROFILE_CHANGED'}
 $p=[Text.Encoding]::UTF8.GetString($profileBytes)|ConvertFrom-Json;$a=$p.websiteRuntimeActivation
 if($p.format -cne 'zn-inventory-local-profile-v1' -or $p.closedPreview -ne $false -or $p.closedPreview -isnot [bool] -or $null -eq $p.https -or $a.approved -ne $true -or $a.approved -isnot [bool] -or $a.companyId -cne $p.companyId){throw 'WEBSITE_PROFILE_APPROVAL_REQUIRED'}
 foreach($name in $a.PSObject.Properties.Name){if($name -cnotin @('approved','endpoint','companyId','publicationId','authorizerId','keyFile','includeTrendyolMedia')){throw 'WEBSITE_PROFILE_INVALID'}}
 foreach($id in @($p.id,$a.companyId,$a.publicationId,$a.authorizerId)){if($id -isnot [string] -or $id -cnotmatch '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'){throw 'WEBSITE_SCOPE_INVALID'}}
 $uri=[uri]$a.endpoint;$address=$null
 if($uri.Scheme -cne 'https' -or $uri.AbsolutePath -cne '/' -or -not $uri.IsDefaultPort -or $uri.Query -or $uri.Fragment -or $uri.UserInfo -or -not $uri.DnsSafeHost.Contains('.') -or [Net.IPAddress]::TryParse($uri.DnsSafeHost,[ref]$address) -or $uri.DnsSafeHost -match '\.(localhost|local|internal|invalid|test|onion)\.?$'){throw 'WEBSITE_PUBLIC_ORIGIN_REQUIRED'}
 $keyPath=Join-Path $base 'website\publication-key.dpapi'
 if($a.keyFile -isnot [string] -or [IO.Path]::GetFullPath($a.keyFile) -cne $keyPath -or $keyPath -ceq $p.https.vaultKeyFile -or $keyPath -ceq $p.https.tlsKeyFile){throw 'WEBSITE_SEPARATE_KEY_REQUIRED'}
 $cursor=$keyPath
 while($cursor){$item=Get-Item -LiteralPath $cursor -Force;if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'WEBSITE_LINKED_PATH'};$parent=Split-Path -Parent $cursor;if($parent -ceq $cursor){break};$cursor=$parent}
 $item=Get-Item -LiteralPath $keyPath -Force;if($item.PSIsContainer -or $item.Length -lt 32 -or $item.Length -gt 32768){throw 'WEBSITE_KEY_FILE_INVALID'}
 $acl=Get-Acl -LiteralPath $keyPath
 if($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $sid){throw 'WEBSITE_KEY_OWNER_INVALID'}
 foreach($rule in $acl.Access){if($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -cne $sid){throw 'WEBSITE_KEY_ACL_INVALID'}}
 $entropy=[Text.Encoding]::UTF8.GetBytes("ZentraInventory/WebsitePublication/v1|$($p.id)|$($a.companyId)|$($a.publicationId)")
 $wrapped=[IO.File]::ReadAllBytes($keyPath);$plain=[Security.Cryptography.ProtectedData]::Unprotect($wrapped,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)
 if($plain.Length -ne 32){throw 'WEBSITE_KEY_LENGTH_INVALID'}
 $stream=[Console]::OpenStandardOutput();$stream.Write($plain,0,$plain.Length);$stream.Flush()
}catch{[Console]::Error.WriteLine('WEBSITE_PROTECTED_KEY_UNAVAILABLE');exit 1}
finally{if($plain){[Array]::Clear($plain,0,$plain.Length)};if($wrapped){[Array]::Clear($wrapped,0,$wrapped.Length)};if($profileBytes){[Array]::Clear($profileBytes,0,$profileBytes.Length)};if($entropy){[Array]::Clear($entropy,0,$entropy.Length)}}
