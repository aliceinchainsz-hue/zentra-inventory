import fs from 'node:fs/promises';
import path from 'node:path';
import {X509Certificate,createHash,createPrivateKey} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import tls from 'node:tls';
import {codeRoot,cleanEnvironment} from './profile.mjs';
const execute=promisify(execFile);
export async function readProtected(profile,kind){
 const file=kind==='tls'?profile.https.tlsKeyFile:profile.https.vaultKeyFile;
 try{const result=await execute(profile.powershellPath,['-NoProfile','-NonInteractive','-File',path.join(codeRoot,'scripts/local/read-secure-material.ps1'),'-Kind',kind,'-Path',file],{windowsHide:true,env:cleanEnvironment(),encoding:'buffer',maxBuffer:32768,timeout:15000});return result.stdout;}
 catch{throw new Error('LOCAL_SECURE_MATERIAL_UNAVAILABLE');}
}
export async function secureMaterial(profile,{vault=false}={}){
 if(!profile.https)return null;
 const cert=await fs.readFile(profile.https.certFile),x509=new X509Certificate(cert),sha256=createHash('sha256').update(x509.raw).digest('hex');
 if(sha256!==profile.https.certSha256||x509.ca||x509.publicKey.asymmetricKeyType!=='rsa'||x509.publicKey.asymmetricKeyDetails?.modulusLength!==3072||!x509.checkHost('localhost')||!x509.checkIP('127.0.0.1')||!x509.keyUsage?.includes('1.3.6.1.5.5.7.3.1'))throw new Error('LOCAL_TLS_IDENTITY_MISMATCH');
 const now=Date.now();if(Date.parse(x509.validFrom)>now||Date.parse(x509.validTo)<=now)throw new Error('LOCAL_TLS_IDENTITY_EXPIRED');
 const der=await readProtected(profile,'tls');let key;
 try{key=Buffer.from(createPrivateKey({key:der,format:'der',type:'pkcs8'}).export({format:'pem',type:'pkcs8'}));}finally{der.fill(0);}
 const master=vault?await readProtected(profile,'vault'):null;
 if(master&&master.length!==32){key.fill(0);master.fill(0);throw new Error('LOCAL_VAULT_KEY_INVALID');}
 return {cert,key,master,sha256,checkServerIdentity:(hostname,peer)=>{
  const invalid=tls.checkServerIdentity(hostname,peer);if(invalid)return invalid;
  if(!peer.raw||createHash('sha256').update(peer.raw).digest('hex')!==sha256)return new Error('LOCAL_TLS_PEER_MISMATCH');
 }};
}
