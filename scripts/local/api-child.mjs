import { loadProfile,apiEnvironment,watchStop,codeRoot,cleanEnvironment } from './profile.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {secureMaterial} from './secure-material.mjs';
import {startChannelLoop} from './channel-loop.mjs';
import {startManagedChannelLoop} from './managed-channel-loop.mjs';
import {prepareWebsitePublication,readWebsiteKey,startWebsiteLoop} from './website-activation.mjs';
const profile=await loadProfile(process.argv[2]),runId=process.argv[3];
const environment=await apiEnvironment(profile);
for(const key of Object.keys(process.env))delete process.env[key];Object.assign(process.env,environment);
const {bootstrap}=await import(pathToFileURL(path.join(codeRoot,'apps/api/dist/main.js')).href);
let material,vault,vaultDb,runtime,approvedReadPort,channelLoop,publication,websiteLoop,app;
async function cleanup(){runtime?.close();publication?.stop();try{await Promise.allSettled([channelLoop?.stop(),websiteLoop?.stop()]);if(app){app.getHttpServer().closeIdleConnections?.();await app.close();}}finally{publication?.close();vault?.destroy();await vaultDb?.onModuleDestroy();vaultDb=undefined;}}
try{material=await secureMaterial(profile,{vault:true});
if(material){
 const {Db}=await import(pathToFileURL(path.join(codeRoot,'apps/api/dist/db.js')).href);vaultDb=new Db();
 const binding=(await vaultDb.query("SELECT company_id::text,environment,seller_id FROM inventory_integrations WHERE provider='trendyol'")).rows[0];
 if(profile.channelRuntimeActivation&&(!binding||binding.company_id!==profile.companyId||binding.environment!==profile.channelRuntimeActivation.environment||binding.seller_id!==profile.channelRuntimeActivation.sellerId))throw new Error('APPROVED_CHANNEL_ACTIVATION_BINDING_MISMATCH');
 if(binding&&binding.company_id===profile.companyId&&['stage','production'].includes(binding.environment)&&/^[1-9][0-9]{0,18}$/.test(binding.seller_id)){
  const {DatabaseCredentialVault}=await import(pathToFileURL(path.join(codeRoot,'apps/api/dist/database-credential-vault.js')).href);
  vault=new DatabaseCredentialVault(vaultDb,{identity:{companyId:profile.companyId,environment:binding.environment,sellerId:binding.seller_id},activeKeyId:profile.https.vaultKeyId,keys:new Map([[profile.https.vaultKeyId,material.master]])});
  const {VaultTrendyolRuntime,RuntimeApprovedV2Adapter}=await import(pathToFileURL(path.join(codeRoot,'apps/api/dist/channel-runtime.js')).href);
  runtime=new VaultTrendyolRuntime(vaultDb,vault,undefined,{activationAllowed:()=>Boolean(profile.channelRuntimeActivation)});approvedReadPort=new RuntimeApprovedV2Adapter(runtime);
 }else{await vaultDb.onModuleDestroy();vaultDb=undefined;}
 material.master?.fill(0);
}
publication=await prepareWebsitePublication(profile,{checkAllowed:async activation=>{const{Db}=await import(pathToFileURL(path.join(codeRoot,'apps/api/dist/db.js')).href),{requireCapability}=await import(pathToFileURL(path.join(codeRoot,'apps/api/dist/permissions.js')).href),probe=new Db();try{if((await probe.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0]?.value===true)return{recovery:true};const authority=await requireCapability(probe,{id:activation.authorizerId},'channel.publish');return{recovery:false,authorized:authority.role==='admin'&&(await probe.companyProfile()).id===activation.companyId};}finally{await probe.onModuleDestroy();}},readKey:(p,a)=>readWebsiteKey(p,a,{environment:cleanEnvironment()})});
app=await bootstrap(profile.ports.api,{...(vault?{credentialEntryPort:vault}:{}),...(runtime?{channelRuntimePort:runtime,approvedReadPort}:{}),...(publication?{websitePublicationPort:publication.port}:{}),...(material?{httpsOptions:{cert:material.cert,key:material.key}}:{})});material?.key.fill(0);
if(runtime){
 const {SyncService}=await import(pathToFileURL(path.join(codeRoot,'apps/api/dist/sync.js')).href);
 const {OrderPoller}=await import(pathToFileURL(path.join(codeRoot,'apps/api/dist/order-poller.js')).href);
 if(process.env.INVENTORY_MANAGED_CHANNELS_MODE==='new-products'){const{ManagedChannelsService}=await import(pathToFileURL(path.join(codeRoot,'apps/api/dist/managed-channels.js')).href);channelLoop=startManagedChannelLoop(app.get(ManagedChannelsService));}
 else channelLoop=startChannelLoop({runtime,orders:new OrderPoller(vaultDb,{runtime}),sync:app.get(SyncService)});
}
if(publication){const{WebsitePublicationService}=await import(pathToFileURL(path.join(codeRoot,'apps/api/dist/website-publication-worker.js')).href);websiteLoop=startWebsiteLoop(app.get(WebsitePublicationService));}
}catch{await cleanup();throw Error('LOCAL_API_STARTUP_FAILED');}finally{material?.master?.fill(0);material?.key?.fill(0);}
watchStop(profile,runId,async()=>{await cleanup();if(process.connected)process.disconnect();process.exit(0);});
if(process.send)process.send({type:'ready',kind:'api',profileId:profile.id});
