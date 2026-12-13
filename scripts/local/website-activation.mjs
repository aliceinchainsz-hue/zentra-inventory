import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {binding,publicOrigin,hmacSigner,UUID} from '../../packages/publication-contract/contract.mjs';
import {createReplicaTransport} from '../../packages/publication-contract/transport.mjs';
import {contactEnvironment} from './channel-activation.mjs';
const execute=promisify(execFile),reader=fileURLToPath(new URL('./read-website-key.ps1',import.meta.url));
export function websiteActivation(profile){
 const raw=profile.websiteRuntimeActivation;if(raw===undefined)return null;
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).some(k=>!['approved','endpoint','companyId','publicationId','authorizerId','keyFile','includeTrendyolMedia'].includes(k))||raw.approved!==true||profile.closedPreview!==false||!profile.https)throw Error('WEBSITE_ACTIVATION_INVALID');
 binding({companyId:raw.companyId,publicationId:raw.publicationId});
 if(raw.companyId!==profile.companyId||typeof raw.authorizerId!=='string'||!UUID.test(raw.authorizerId)||raw.authorizerId!==raw.authorizerId.toLowerCase()||raw.includeTrendyolMedia!==undefined&&typeof raw.includeTrendyolMedia!=='boolean')throw Error('WEBSITE_ACTIVATION_BINDING_INVALID');
 const base=profile.base??(typeof profile.file==='string'?path.dirname(profile.file):null);
 if(!base||typeof raw.keyFile!=='string'||!path.isAbsolute(raw.keyFile)||path.resolve(raw.keyFile)!==path.join(base,'website','publication-key.dpapi')||[profile.https.tlsKeyFile,profile.https.vaultKeyFile].some(v=>typeof v==='string'&&path.resolve(v)===path.resolve(raw.keyFile)))throw Error('WEBSITE_SEPARATE_PROFILE_KEY_REQUIRED');
 const contact=contactEnvironment(profile.storeContact);
 return Object.freeze({approved:true,endpoint:publicOrigin(raw.endpoint),companyId:raw.companyId,publicationId:raw.publicationId,authorizerId:raw.authorizerId,keyFile:raw.keyFile,includeTrendyolMedia:raw.includeTrendyolMedia===true,contact:contact.ZENTRA_CONTACT_MODE==='whatsapp'?{mode:'whatsapp',number:contact.ZENTRA_WHATSAPP_NUMBER}:{mode:'disabled'}});
}
export async function readWebsiteKey(profile,activation,{executeFile=execute,environment={}}={}){
 if(!profile.file||!profile.sourceSha256||createHash('sha256').update(await fs.readFile(profile.file)).digest('hex')!==profile.sourceSha256||websiteActivation(profile)?.keyFile!==activation.keyFile)throw Error('WEBSITE_PROFILE_CHANGED');
 let result;
 try{result=await executeFile(profile.powershellPath??'pwsh',['-NoProfile','-NonInteractive','-File',reader,'-ProfileFile',profile.file,'-ExpectedProfileSha256',profile.sourceSha256],{windowsHide:true,env:environment,encoding:'buffer',maxBuffer:32768,timeout:15000});}
 catch(error){error?.stdout?.fill?.(0);error?.stderr?.fill?.(0);throw Error('WEBSITE_PROTECTED_KEY_UNAVAILABLE');}
 if(!Buffer.isBuffer(result.stdout)||result.stdout.length!==32){result.stdout?.fill?.(0);throw Error('WEBSITE_PROTECTED_KEY_INVALID');}
 return result.stdout;
}
/** No key access without an explicit approved profile AND a safe bound DB probe.
 * The caller owns the returned signer lifetime; no listener/timer starts here. */
export async function prepareWebsitePublication(profile,{checkAllowed,readKey=readWebsiteKey,transportFactory=createReplicaTransport,signerFactory=hmacSigner,fetchImpl=globalThis.fetch}={}){
 const activation=websiteActivation(profile);if(!activation)return null;
 if(typeof checkAllowed!=='function')throw Error('WEBSITE_AUTHORITY_CHECK_REQUIRED');
 const authority=await checkAllowed(activation);if(authority?.recovery===true)return null;if(authority?.authorized!==true)throw Error('WEBSITE_CURRENT_AUTHORITY_REQUIRED');
 const key=await readKey(profile,activation);let signer;
 try{signer=signerFactory(key);}finally{key.fill(0);}
 let closed=false;const shutdown=new AbortController();
 const beforeRequest=async()=>{
  shutdown.signal.throwIfAborted();let current;
  try{current=websiteActivation(profile);}catch{throw Error('WEBSITE_PROFILE_CHANGED');}
  if(!current||JSON.stringify(current)!==JSON.stringify(activation))throw Error('WEBSITE_PROFILE_CHANGED');
  try{if(profile.file&&profile.sourceSha256&&createHash('sha256').update(await fs.readFile(profile.file)).digest('hex')!==profile.sourceSha256)throw Error('WEBSITE_PROFILE_CHANGED');}catch{throw Error('WEBSITE_PROFILE_CHANGED');}
  let permission;try{permission=await checkAllowed(activation);}catch{throw Error('WEBSITE_CURRENT_AUTHORITY_REQUIRED');}
  if(permission?.recovery===true)throw Error('WEBSITE_RECOVERY_MODE');
  if(permission?.authorized!==true)throw Error('WEBSITE_CURRENT_AUTHORITY_REQUIRED');
  shutdown.signal.throwIfAborted();
 };
 try{const transport=transportFactory({endpoint:activation.endpoint,scope:{companyId:activation.companyId,publicationId:activation.publicationId},signer,beforeRequest,fetchImpl:async(input,init)=>{shutdown.signal.throwIfAborted();return fetchImpl(input,{...init,signal:AbortSignal.any([shutdown.signal,...(init?.signal?[init.signal]:[])])});}});
  return{port:Object.freeze({configurationApproved:true,scope:Object.freeze({companyId:activation.companyId,publicationId:activation.publicationId}),publicOrigin:activation.endpoint,authorizerId:activation.authorizerId,contact:Object.freeze(activation.contact),includeTrendyolMedia:activation.includeTrendyolMedia,transport}),stop(){shutdown.abort();},close(){if(!closed){closed=true;shutdown.abort();signer.destroy();}}};
 }catch(error){signer.destroy();throw error;}
}
export function startWebsiteLoop(service,{interval=5000}={}){
 if(typeof service?.tick!=='function'||typeof service?.close!=='function'||!Number.isSafeInteger(interval)||interval<5000)throw Error('WEBSITE_LOOP_INVALID');
 let stopping=false,timer,wake;const done=(async()=>{while(!stopping){try{await service.tick();}catch{process.stderr.write('Site yayın kuyruğu tamamlanamadı; yerel durumu kontrol edin.\n');}if(!stopping)await new Promise(resolve=>{wake=resolve;timer=setTimeout(resolve,interval);});}})();
 return{async stop(){stopping=true;clearTimeout(timer);wake?.();await service.close();await done;}};
}
