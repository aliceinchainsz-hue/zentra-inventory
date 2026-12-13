import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash,randomUUID } from 'node:crypto';
import {channelActivation,contactEnvironment} from './channel-activation.mjs';
import {websiteActivation} from './website-activation.mjs';
export const codeRoot=fileURLToPath(new URL('../../',import.meta.url));
export const version='1.3.0-local.20261028';
export async function atomicJson(file,value){
 const temporary=file+'.'+randomUUID()+'.tmp';await fs.writeFile(temporary,JSON.stringify(value,null,2),{flag:'wx',mode:0o600});
 for(let attempt=0;;attempt++){try{await fs.rename(temporary,file);return;}catch(error){if(!['EPERM','EACCES','EBUSY'].includes(error?.code)||attempt>=100)throw error;await new Promise(done=>setTimeout(done,20));}}
}
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export function inside(root,target){const relative=path.relative(path.resolve(root),path.resolve(target));return relative===''||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative));}
export async function loadProfile(file){
 file=path.resolve(file);const source=await fs.readFile(file),p=JSON.parse(source.toString('utf8'));
 if(p.format!=='zn-inventory-local-profile-v1'||!uuid.test(p.id)||p.database?.host!=='127.0.0.1'||!/^[a-z][a-z0-9_]{0,62}$/.test(p.database.user)||!/^[a-z][a-z0-9_]{0,62}$/.test(p.database.name))throw new Error('INVALID_LOCAL_PROFILE');
 const base=path.dirname(file);
 for(const value of [p.database.port,p.ports?.api,p.ports?.console,p.ports?.store])if(!Number.isInteger(value)||value<1024||value>65535)throw new Error('INVALID_LOCAL_PORT');
 if(Object.keys(p.ports).sort().join(',')!=='api,console,store'||new Set([p.database.port,...Object.values(p.ports)]).size!==4)throw new Error('PROFILE_PORT_COLLISION');
 for(const key of ['filesRoot','runtimeDirectory','backupDirectory'])if(!path.isAbsolute(p[key])||!inside(base,p[key]))throw new Error('PROFILE_WRITE_PATH_OUTSIDE_PRIVATE_ROOT');
 for(const value of [p.database.passwordFile,p.database.dataDirectory,p.database.pgBin,p.setupTokenFile])if(!path.isAbsolute(value))throw new Error('PROFILE_ABSOLUTE_PATH_REQUIRED');
 if(!inside(base,p.database.dataDirectory)){
  if(!p.databaseOwnerProfileFile||!path.isAbsolute(p.databaseOwnerProfileFile))throw new Error('DATABASE_OUTSIDE_OWNED_PROFILE');
  const owner=JSON.parse(await fs.readFile(p.databaseOwnerProfileFile,'utf8'));
  if(owner.format!=='zn-inventory-local-profile-v1'||!inside(path.dirname(p.databaseOwnerProfileFile),owner.database.dataDirectory)||['host','port','user','passwordFile','dataDirectory','pgBin'].some(key=>owner.database[key]!==p.database[key]))throw new Error('SHARED_DATABASE_OWNER_MISMATCH');
 }
 if(!uuid.test(p.companyId)||!/^[a-zA-Z0-9_]{1,64}$/.test(p.cookieName))throw new Error('LOCAL_SAFETY_PROFILE_REQUIRED');
 const website=websiteActivation({...p,file,base});channelActivation(p,{websiteApproved:Boolean(website)});contactEnvironment(p.storeContact);
 if(p.configurationActionsApproved!==undefined&&typeof p.configurationActionsApproved!=='boolean'||p.configurationActionsApproved===true&&!p.https)throw new Error('LOCAL_CONFIGURATION_ACTION_APPROVAL_INVALID');
 if(p.https){for(const value of [p.https.certFile,p.https.tlsKeyFile,p.https.vaultKeyFile])if(typeof value!=='string'||!path.isAbsolute(value))throw new Error('INVALID_LOCAL_HTTPS_PATH');if(!/^[a-f0-9]{64}$/.test(p.https.certSha256)||!/^[a-zA-Z0-9_-]{1,64}$/.test(p.https.vaultKeyId)||path.resolve(p.https.certFile)!==path.join(path.dirname(p.https.tlsKeyFile),'server-cert.pem'))throw new Error('INVALID_LOCAL_HTTPS_IDENTITY');}
 return {...p,file,base,sourceSha256:createHash('sha256').update(source).digest('hex')};
}
export function cleanEnvironment(extra={}){
 const env={};for(const key of ['PATH','Path','PATHEXT','SystemRoot','SYSTEMROOT','WINDIR','COMSPEC','TEMP','TMP','LOCALAPPDATA','APPDATA','USERPROFILE','HOMEDRIVE','HOMEPATH','SYSTEMDRIVE','ProgramFiles','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE'])if(process.env[key])env[key]=process.env[key];
 return {...env,NEXT_TELEMETRY_DISABLED:'1',NODE_ENV:'production',...extra};
}
export async function apiEnvironment(profile){
 const website=websiteActivation(profile),activation=channelActivation(profile,{websiteApproved:Boolean(website)}),contact={...contactEnvironment(profile.storeContact),INVENTORY_CONFIGURATION_ACTIONS_ALLOWED:profile.configurationActionsApproved===true&&profile.https?'true':'false'};
 const password=(await fs.readFile(profile.database.passwordFile,'utf8')).trim();
 if(!password||password.length>512)throw new Error('LOCAL_DATABASE_CREDENTIAL_UNAVAILABLE');
 const databaseUrl=`postgresql://${encodeURIComponent(profile.database.user)}:${encodeURIComponent(password)}@127.0.0.1:${profile.database.port}/${profile.database.name}`;
 return cleanEnvironment({NODE_ENV:'development',NODE_OPTIONS:'',DATABASE_URL:databaseUrl,PORT:String(profile.ports.api),HOST:'127.0.0.1',INVENTORY_COMPANY_ID:profile.companyId,INVENTORY_FILES_ROOT:profile.filesRoot,INVENTORY_PROFILE_FILE:profile.file,INVENTORY_PROFILE_SHA256:createHash('sha256').update(await fs.readFile(profile.file)).digest('hex'),INVENTORY_POWERSHELL:profile.powershellPath??'pwsh',INVENTORY_LOCAL_VERSION:version,INVENTORY_LOCAL_PROFILE_ID:profile.id,SETUP_TOKEN_FILE:profile.setupTokenFile,SESSION_COOKIE_NAME:profile.cookieName,PAYMENT_MODE:'test',STORE_CLOSED_PREVIEW:activation||website?'false':'true',SESSION_COOKIE_SECURE:profile.https?'true':'false',ALLOWED_ORIGINS:[...Object.values(profile.ports).flatMap(port=>[`${profile.https?'https':'http'}://127.0.0.1:${port}`,`${profile.https?'https':'http'}://localhost:${port}`])].join(','),INVENTORY_MANAGED_CHANNELS_MODE:profile.ephemeralTest===true?'':'new-products',TRENDYOL_MANAGED_WRITES_ENABLED:activation?.productionWritesApproved===true?'true':'false',TRENDYOL_MANAGED_ORDER_INGEST_ENABLED:activation?.productionWritesApproved===true?'true':'false',TRENDYOL_WRITES_ENABLED:'false',TRENDYOL_PRODUCTION_WRITES_ENABLED:activation?.productionWritesApproved===true?'true':'false',TRENDYOL_ORDER_INGEST_ENABLED:'false',TRENDYOL_API_KEY:'',TRENDYOL_API_SECRET:'',TRENDYOL_SELLER_ID:'',TRENDYOL_PROVIDER_CONFIRMED:activation?.productionProviderConfirmed===true?'true':'false',TRENDYOL_ENVIRONMENT:activation?.environment??'stage',ZENTRA_NO_LISTEN:'true',...contact});
}
export function watchStop(profile,runId,stop){
 let stopping=false;
 const request=path.join(profile.runtimeDirectory,'stop.json');
 const timer=setInterval(async()=>{if(stopping)return;try{const value=JSON.parse(await fs.readFile(request,'utf8'));if(value.runId!==runId||value.action!=='stop')return;stopping=true;clearInterval(timer);await stop();}catch(error){if(error?.code!=='ENOENT'&&stopping)process.exitCode=1;}},500);
 const message=async value=>{if(!stopping&&value?.action==='stop'&&value.runId===runId){stopping=true;clearInterval(timer);await stop();}};
 process.on('message',message);return()=>{clearInterval(timer);process.removeListener('message',message);};
}
