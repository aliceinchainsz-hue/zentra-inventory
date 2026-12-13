param([Parameter(Mandatory=$true)][string]$ProfileFile)
. (Join-Path $PSScriptRoot 'backup-common.ps1')
[void](Read-LocalProfile $ProfileFile)
Write-Output 'PROFILE_PRIVACY_OK'
