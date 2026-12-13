import { BadRequestException,ConflictException,Inject,Injectable,NotFoundException,ServiceUnavailableException } from '@nestjs/common';
import { createHash,randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream,createWriteStream } from 'node:fs';
import { mkdir,readFile,writeFile,lstat,rename,readdir } from 'node:fs/promises';
import { dirname,isAbsolute,join,relative,resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request } from 'express';
import { z } from 'zod';
import { Db } from './db.js';
import { settings,apiRoot } from './config.js';
import https from 'node:https';
import tls from 'node:tls';

const uuid=z.string().uuid().transform(s=>s.toLowerCase());
type Job={id:string;actorId:string;kind:'backup'|'restore';status:'uploading'|'running'|'completed'|'failed'|'unconfirmed';createdAt:string;failure?:string};
type Context={file:string;base:string;directory:string;jobs:string;profileId:string;companyId:string};
const inside=(root:string,target:string)=>{const rel=relative(resolve(root),resolve(target));return rel!==''&&!rel.startsWith('..')&&!isAbsolute(rel);};
const cleanEnv=()=>{const env:NodeJS.ProcessEnv={};for(const k of ['PATH','Path','PATHEXT','SystemRoot','SYSTEMROOT','WINDIR','COMSPEC','TEMP','TMP','LOCALAPPDATA','APPDATA','USERPROFILE','HOMEDRIVE','HOMEPATH'])if(process.env[k])env[k]=process.env[k];return env;};
const toolsRoot=resolve(apiRoot,'../../scripts/local');

@Injectable()
export class LocalBackupsService {
 private verified?:Promise<Context>;
 constructor(@Inject(Db)private readonly db:Db){}
 private async context():Promise<Context>{
  if(!this.verified)this.verified=this.verifyContext().catch(error=>{this.verified=undefined;throw error;});
  return this.verified;
 }
 private async verifyContext(){
  const file=settings.localProfileFile;if(!file||!isAbsolute(file))throw new ServiceUnavailableException('Yerel yedekleme profili hazır değil.');
  const bytes=await readFile(file);if(!settings.localProfileSha256||createHash('sha256').update(bytes).digest('hex')!==settings.localProfileSha256)throw new ServiceUnavailableException('Çalışan profil değişti; uygulamayı kendi başlatıcısıyla yeniden açın.');
  const p=JSON.parse(bytes.toString('utf8')),base=dirname(file);
  if(p.format!=='zn-inventory-local-profile-v1'||!uuid.safeParse(p.id).success||!isAbsolute(p.backupDirectory)||!inside(base,p.backupDirectory))throw new ServiceUnavailableException('Yedekleme profili doğrulanamadı.');
  const company=await this.db.companyProfile();
  const identity=(await this.db.query('SELECT current_database() AS name,inet_server_port() AS port')).rows[0];
  if(company.id!==p.companyId||identity.name!==p.database.name||identity.port!==p.database.port)throw new ServiceUnavailableException('Yedekleme veritabanı kapsamı eşleşmedi.');
  await new Promise<void>((done,fail)=>{const child=spawn(settings.powershellPath,['-NoProfile','-File',join(toolsRoot,'check-profile.ps1'),'-ProfileFile',file],{windowsHide:true,env:cleanEnv(),stdio:'ignore'});child.once('error',fail);child.once('close',code=>code===0?done():fail(new Error('PROFILE_PRIVACY_CHECK_FAILED')));});
  const jobs=join(p.backupDirectory,'jobs');await mkdir(jobs,{recursive:true,mode:0o700});
  return {file,base,directory:p.backupDirectory,jobs,profileId:p.id,companyId:p.companyId};
 }
 async available(){if(!settings.localProfileFile)return {available:false};await this.context();return {available:true,version:'1.2.1-local.20261026'};}
 async list(actorId:string){const context=await this.context(),items=[];for(const name of await readdir(context.jobs)){if(!/^[a-f0-9-]{36}\.json$/.test(name))continue;try{const job=await this.readJob(context,name.slice(0,-5),actorId);items.push({...await this.status(actorId,job.id),createdAt:job.createdAt});}catch{}}return {items:items.sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,50)};}
 private jobFile(context:Context,id:string){return join(context.jobs,id+'.json');}
 private async readJob(context:Context,id:string,actorId:string):Promise<Job>{
  let job:Job;try{job=JSON.parse(await readFile(this.jobFile(context,id),'utf8'));}catch{throw new NotFoundException('Yedekleme işlemi bulunamadı.');}
  if(job.id!==id||job.actorId!==actorId||!['backup','restore'].includes(job.kind))throw new NotFoundException('Yedekleme işlemi bulunamadı.');return job;
 }
 private async saveJob(context:Context,job:Job){const temporary=join(context.jobs,`${job.id}.${randomUUID()}.tmp`);await writeFile(temporary,JSON.stringify(job),{flag:'wx',mode:0o600});await rename(temporary,this.jobFile(context,job.id));}
 private async claim(context:Context,id:string,actorId:string,kind:Job['kind']):Promise<{job:Job;created:boolean}>{
  const job:Job={id,actorId,kind,status:kind==='restore'?'uploading':'running',createdAt:new Date().toISOString()};
  try{await writeFile(this.jobFile(context,id),JSON.stringify(job),{flag:'wx',mode:0o600});return {job,created:true};}
  catch(error){if(!(error&&typeof error==='object'&&'code'in error&&error.code==='EEXIST'))throw error;const old=await this.readJob(context,id,actorId);if(old.kind!==kind)throw new ConflictException('İşlem anahtarı başka bir yedekleme işlemine ait.');return {job:old,created:false};}
 }
 private run(context:Context,job:Job,backupFile?:string){
  const args=['-NoProfile','-File',join(toolsRoot,job.kind==='backup'?'backup.ps1':'restore.ps1'),'-ProfileFile',context.file,'-RequestId',job.id,...(backupFile?['-BackupFile',backupFile]:[])];
  const child=spawn(settings.powershellPath,args,{windowsHide:true,env:{...cleanEnv(),INVENTORY_EXPECTED_PROFILE_SHA256:settings.localProfileSha256},stdio:'ignore'});
  const timer=setTimeout(()=>{job.status='unconfirmed';void this.saveJob(context,job);},310000);timer.unref();
  child.once('error',()=>{clearTimeout(timer);job.status='failed';job.failure='LOCAL_BACKUP_TOOL_UNAVAILABLE';void this.saveJob(context,job);});
  child.once('close',async code=>{clearTimeout(timer);try{const result=JSON.parse(await readFile(join(context.directory,`${job.id}.${job.kind}-result.json`),'utf8'));job.status=code===0&&result.status==='completed'?'completed':'failed';if(job.status==='failed')job.failure='LOCAL_BACKUP_VALIDATION_FAILED';}catch{job.status=code===0?'unconfirmed':'failed';job.failure='LOCAL_BACKUP_RESULT_UNCONFIRMED';}await this.saveJob(context,job).catch(()=>{});});
 }
 async create(actorId:string,raw:unknown){const {requestId}=z.object({requestId:uuid}).strict().parse(raw),context=await this.context(),claimed=await this.claim(context,requestId,actorId,'backup');if(claimed.created)this.run(context,claimed.job);return this.status(actorId,requestId);}
 async upload(actorId:string,rawId:unknown,request:Request){
  const id=uuid.parse(rawId),context=await this.context(),claimed=await this.claim(context,id,actorId,'restore');
  if(!claimed.created){request.resume();return this.status(actorId,id);}
  const input=join(context.directory,id+'.restore-upload.zip');let total=0;
  const limit=new Transform({transform(chunk,_encoding,done){total+=chunk.length;if(total>5*1024**3)done(new Error('BACKUP_UPLOAD_TOO_LARGE'));else done(null,chunk);}});
  try{if(!['application/zip','application/octet-stream'].includes((request.get('Content-Type')??'').split(';')[0]))throw new BadRequestException('ZIP yedek dosyası gerekli.');await pipeline(request,limit,createWriteStream(input,{flags:'wx',mode:0o600}));if(total<32)throw new BadRequestException('Yedek dosyası tamamlanmamış.');claimed.job.status='running';await this.saveJob(context,claimed.job);this.run(context,claimed.job,input);}
  catch{claimed.job.status='failed';claimed.job.failure='BACKUP_UPLOAD_FAILED';await this.saveJob(context,claimed.job);throw new BadRequestException('Yedek dosyası yüklenemedi. Mevcut veriler değişmedi.');}
  return this.status(actorId,id);
 }
 async status(actorId:string,rawId:unknown){
  const id=uuid.parse(rawId),context=await this.context(),job=await this.readJob(context,id,actorId);
  let receipt:Record<string,unknown>|undefined;
  try{receipt=JSON.parse(await readFile(join(context.directory,`${id}.${job.kind}-result.json`),'utf8'));if(receipt?.requestId===id&&receipt.status==='completed')job.status='completed';else if(receipt?.status==='failed')job.status='failed';}catch{}
  return {id:job.id,kind:job.kind,status:job.status,...(job.status==='completed'&&receipt?{mediaFiles:receipt.mediaFiles,bytes:receipt.bytes,fileName:receipt.fileName,recoveryMode:receipt.recoveryMode,originalDatabaseReplaced:false}:{}),...(job.status==='failed'?{message:'Yedek doğrulanamadı veya işlem tamamlanamadı. Mevcut çalışma alanı korundu.'}:{})};
 }
 async download(actorId:string,rawId:unknown){
  const id=uuid.parse(rawId),context=await this.context(),job=await this.readJob(context,id,actorId);
  if(job.kind!=='backup'||(await this.status(actorId,id)).status!=='completed')throw new NotFoundException('Tamamlanmış yedek bulunamadı.');
  const receipt=JSON.parse(await readFile(join(context.directory,`${id}.backup-result.json`),'utf8')),file=join(context.directory,`ZentraInventory-${id}.zip`),stat=await lstat(file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==receipt.bytes)throw new ServiceUnavailableException('Yedek dosyası doğrulanamadı.');
  const digest=createHash('sha256');for await(const chunk of createReadStream(file))digest.update(chunk);
  if(digest.digest('hex')!==receipt.sha256)throw new ServiceUnavailableException('Yedek bütünlüğü doğrulanamadı.');return {file,name:`ZentraInventory-${id}.zip`};
 }
 async restoredProfile(actorId:string,rawId:unknown){
  const id=uuid.parse(rawId),context=await this.context(),job=await this.readJob(context,id,actorId);
  if(job.kind!=='restore'||(await this.status(actorId,id)).status!=='completed')throw new NotFoundException('Doğrulanmış kurtarma kopyası bulunamadı.');
  const result=JSON.parse(await readFile(join(context.directory,`${id}.restore-result.json`),'utf8'));
  const expected=join(context.base,'restores',id,'profile.json');if(resolve(result.profileFile)!==resolve(expected))throw new ServiceUnavailableException('Kurtarma profilinin kapsamı doğrulanamadı.');return expected;
 }
 async openRestored(actorId:string,rawId:unknown){
  const file=await this.restoredProfile(actorId,rawId),profile=JSON.parse(await readFile(file,'utf8'));
  await new Promise<void>((done,fail)=>{
   const child=spawn(settings.powershellPath,['-NoProfile','-File',resolve(toolsRoot,'../Start-ZentraInventory.ps1'),'-ProfileFile',file,'-NoBrowser'],{windowsHide:true,env:cleanEnv(),stdio:'ignore'});
   const timer=setTimeout(()=>fail(new ServiceUnavailableException('Kurtarma kopyasının açılış sonucu henüz doğrulanmadı; aynı kopyayı yeniden kontrol edin.')),125000);timer.unref();
   child.once('error',()=>{clearTimeout(timer);fail(new ServiceUnavailableException('Yerel başlatıcı açılamadı.'));});
   child.once('close',code=>{clearTimeout(timer);code===0?done():fail(new ServiceUnavailableException('Kurtarma kopyası açılamadı. Mevcut çalışma alanı korundu.'));});
  });
  const scheme=profile.https?'https':'http',healthUrl=`${scheme}://127.0.0.1:${profile.ports.api}/api/health`;
  const health=profile.https?await new Promise<{localProfileId:string}>((done,fail)=>{
   void readFile(profile.https.certFile).then(cert=>{const request=https.get(healthUrl,{ca:cert,rejectUnauthorized:true,checkServerIdentity:(host,peer)=>{const error=tls.checkServerIdentity(host,peer);if(error)return error;if(!peer.raw||createHash('sha256').update(peer.raw).digest('hex')!==profile.https.certSha256)return new Error('RESTORED_TLS_IDENTITY_MISMATCH');}},response=>{let bytes=0;const chunks:Buffer[]=[];response.on('data',chunk=>{bytes+=chunk.length;if(bytes>32768)request.destroy(new Error('RESTORED_HEALTH_TOO_LARGE'));else chunks.push(chunk);});response.on('end',()=>{try{if(response.statusCode!==200)throw new Error('RESTORED_HEALTH_FAILED');done(JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch(error){fail(error);}});});request.on('error',fail);request.setTimeout(5000,()=>request.destroy(new Error('RESTORED_HEALTH_TIMEOUT')));}).catch(fail);
  }):await fetch(healthUrl,{signal:AbortSignal.timeout(5000)}).then(r=>r.json());
  if(health.localProfileId!==profile.id)throw new ServiceUnavailableException('Kurtarma kopyasının kimliği doğrulanamadı.');
  return {profileId:profile.id,inventoryUrl:`${scheme}://localhost:${profile.ports.console}`,storeUrl:`${scheme}://localhost:${profile.ports.store}/magaza`,recoveryMode:true};
 }
}
