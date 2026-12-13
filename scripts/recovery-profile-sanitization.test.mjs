import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const execute=promisify(execFile);
test('actual restore profile sanitation clears both outbound activations while preserving original and HTTPS metadata',{skip:process.platform!=='win32'?'Windows PowerShell profile-copy regression':false},async()=>{
 const source=await fs.readFile(new URL('./local/restore.ps1',import.meta.url),'utf8');
 const block=source.match(/# RECOVERY_PROFILE_ACTIVATION_BEGIN\r?\n([\s\S]*?)# RECOVERY_PROFILE_ACTIVATION_END/);assert.ok(block,'supported restore sanitation block is required');
 const command=`$ErrorActionPreference='Stop';$original=[pscustomobject]@{closedPreview=$false;websiteRuntimeActivation=[pscustomobject]@{approved=$true;endpoint='https://synthetic.invalid';keyFile='C:\\synthetic-only\\website\\publication-key.dpapi'};channelRuntimeActivation=[pscustomobject]@{approved=$true;environment='stage';sellerId='000000'};configurationActionsApproved=$true;https=[pscustomobject]@{certFile='synthetic-cert.pem';tlsKeyFile='synthetic-tls.dpapi';vaultKeyFile='synthetic-vault.dpapi';certSha256=('a'*64);vaultKeyId='synthetic-key'}};$before=$original|ConvertTo-Json -Depth 10 -Compress;$restored=$original|ConvertTo-Json -Depth 10|ConvertFrom-Json;${block[1]};$absent=@('websiteRuntimeActivation','channelRuntimeActivation','configurationActionsApproved'|Where-Object {$null -eq $restored.PSObject.Properties[$_]});[ordered]@{closedPreview=$restored.closedPreview;activationFieldsAbsent=$absent;httpsPreserved=(($original.https|ConvertTo-Json -Compress)-ceq($restored.https|ConvertTo-Json -Compress));originalUnchanged=($before-ceq($original|ConvertTo-Json -Depth 10 -Compress))}|ConvertTo-Json -Depth 5 -Compress`;
 // Pure object transformation only: no fixture, DB, key file, ACL or network.
 const result=JSON.parse((await execute('pwsh',['-NoProfile','-Command',command],{windowsHide:true})).stdout);
 assert.equal(result.closedPreview,true);assert.deepEqual(result.activationFieldsAbsent,['websiteRuntimeActivation','channelRuntimeActivation','configurationActionsApproved']);assert.equal(result.httpsPreserved,true);assert.equal(result.originalUnchanged,true);
});
