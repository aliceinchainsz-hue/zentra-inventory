import { Injectable, Inject, UnauthorizedException, ForbiddenException, ConflictException, NotFoundException } from '@nestjs/common';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import * as argon2 from 'argon2';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Db, hash, audit, idempotent, canonicalUuid, type Tx } from './db.js';
import { settings } from './config.js';
import { effectiveCapabilities, normalizeCapabilityOverrides, capabilityOverridesSchema, requireCapability as requireCurrentCapability, type Capability, type CapabilityOverrides } from './permissions.js';
export type Actor = { id:string; email:string; name:string; role:'admin'|'operator'; capabilities?:Capability[] };
export type ManagedUser = Actor & { active:boolean };
export type UserAccessResult = { user:ManagedUser; changed:boolean; revokedSessions:number };
export type PermissionUser = ManagedUser & { capabilities:Capability[]; capabilityOverrides:CapabilityOverrides; accessVersion:number };
export type UserPermissionsResult = { user:PermissionUser; changed:boolean; revokedSessions:number };
const userPermissionsSchema=z.object({accessVersion:z.number().int().positive().max(2147483646),capabilityOverrides:capabilityOverridesSchema}).strict();
const userAccessSchema=z.object({role:z.enum(['admin','operator']).optional(),active:z.boolean().optional()}).strict().refine(i=>i.role!==undefined||i.active!==undefined,'Yetki veya hesap durumu gerekli.');
const userManagementLock="SELECT pg_advisory_xact_lock(hashtextextended('user-management',0))";
export function equalSecret(a:string,b:string) {const x=Buffer.from(hash(a)),y=Buffer.from(hash(b));return timingSafeEqual(x,y);}
export const passwordSchema=z.string().min(12,'Parola en az 12 karakter olmalı.').max(128);
export const loginSchema=z.object({email:z.string().email().max(254).transform(x=>x.toLowerCase()),password:z.string().min(1).max(128)}).strict();
export const setupSchema=loginSchema.extend({password:passwordSchema,name:z.string().trim().min(2).max(100),token:z.string().min(32).max(200)}).strict();
@Injectable()
export class AuthService {
 constructor(@Inject(Db) private readonly db:Db){}
 async status(){return {setupRequired:!(await this.db.query('SELECT 1 FROM users LIMIT 1')).rowCount};}
 private setCookie(res:Response,token:string){res.cookie(settings.sessionCookieName,token,{httpOnly:true,secure:settings.secureCookies,sameSite:'lax',path:'/',maxAge:8*3600*1000});}
 async setup(raw:unknown,res:Response){
  const input=setupSchema.parse(raw);
  let expected='';try{expected=(await readFile(settings.setupTokenFile,'utf8')).trim();}catch{throw new ForbiddenException('Kurulum anahtarı hazırlanmadı. Yerel kurulum aracını çalıştırın.');}
  if(!equalSecret(input.token,expected))throw new ForbiddenException('Kurulum anahtarı geçersiz.');
  const passwordHash=await argon2.hash(input.password,{type:argon2.argon2id});
  const session=await this.db.tx(async c=>{
   await c.query(userManagementLock);
   await c.query("SELECT pg_advisory_xact_lock(hashtextextended('first-admin',0))");
   if((await c.query('SELECT 1 FROM users LIMIT 1')).rowCount)throw new ConflictException('İlk kullanıcı zaten oluşturuldu.');
   const user:Actor={id:randomUUID(),email:input.email,name:input.name,role:'admin',capabilities:effectiveCapabilities('admin',null)};
   await c.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)',[user.id,user.email,user.name,passwordHash,user.role]);
   const token=randomBytes(32).toString('hex'),csrfToken=randomBytes(32).toString('hex');
   await c.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '8 hours')",[hash(token),user.id,csrfToken]);
   await audit(c,user.id,'auth.setup',user.id);return {user,token,csrfToken};
  });this.setCookie(res,session.token);return {user:session.user,csrfToken:session.csrfToken};
 }
 async login(raw:unknown,res:Response){
  const input=loginSchema.parse(raw);const row=(await this.db.query('SELECT * FROM users WHERE email=$1 AND active=true',[input.email])).rows[0];
  if(!row || !(await argon2.verify(row.password_hash,input.password))) throw new UnauthorizedException('E-posta veya parola hatalı.');
  const token=randomBytes(32).toString('hex'),csrfToken=randomBytes(32).toString('hex');
  // An access change locks this same row before deleting sessions. A login that
  // verified an older active account cannot insert a session after deactivation.
  const user=await this.db.tx(async c=>{
   const current=(await c.query('SELECT id,email,name,role,password_hash,capability_overrides FROM users WHERE id=$1 AND active=true FOR SHARE',[row.id])).rows[0];
   if(!current||current.password_hash!==row.password_hash)throw new UnauthorizedException('E-posta veya parola hatalı.');
   await c.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '8 hours')",[hash(token),current.id,csrfToken]);
   return {id:current.id,email:current.email,name:current.name,role:current.role,capabilities:effectiveCapabilities(current.role,current.capability_overrides)};
  });
  this.setCookie(res,token);return {user,csrfToken};
 }
 async session(req:Request){
  const token=req.cookies?.[settings.sessionCookieName];if(typeof token!=='string')throw new UnauthorizedException('Oturum açın.');
  const row=(await this.db.query('SELECT u.id,u.email,u.name,u.role,u.capability_overrides,s.csrf_token FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND u.active=true',[hash(token)])).rows[0];
  if(!row)throw new UnauthorizedException('Oturum süresi doldu.');
  return {user:{id:row.id,email:row.email,name:row.name,role:row.role,capabilities:effectiveCapabilities(row.role,row.capability_overrides)} as Actor,csrfToken:row.csrf_token as string};
 }
 async require(req:Request,admin=false){
  const s=await this.session(req);
  if(admin&&s.user.role!=='admin')throw new ForbiddenException('Bu işlem için yönetici yetkisi gerekli.');
  if(!['GET','HEAD','OPTIONS'].includes(req.method)){
   const csrf=req.get('X-CSRF-Token');if(!csrf||!equalSecret(csrf,s.csrfToken))throw new ForbiddenException('Güvenlik doğrulaması başarısız. Sayfayı yenileyin.');
  }return s.user;
 }
 async logout(req:Request,res:Response){await this.require(req);await this.db.query('DELETE FROM sessions WHERE token_hash=$1',[hash(req.cookies[settings.sessionCookieName])]);res.clearCookie(settings.sessionCookieName,{path:'/',httpOnly:true,sameSite:'lax',secure:settings.secureCookies});return {ok:true};}
 async requireCapability(req:Request,capability:Capability){return requireCurrentCapability(this.db,await this.require(req),capability);}
 async listUsers():Promise<{items:PermissionUser[]}>{
  const rows=(await this.db.query('SELECT id,email,name,role,active,capability_overrides,access_version FROM users ORDER BY created_at')).rows;
  return {items:rows.map(row=>this.permissionUser(row))};
 }
 private permissionUser(row:Record<string,unknown>):PermissionUser{
  return {id:String(row.id),email:String(row.email),name:String(row.name),role:row.role as Actor['role'],active:row.active===true,capabilities:effectiveCapabilities(row.role,row.capability_overrides),capabilityOverrides:normalizeCapabilityOverrides(row.capability_overrides),accessVersion:Number(row.access_version)};
 }
 private async pauseAuthorizedIntegrations(c:Tx,userId:string){
  // Old isolated auth schemas have no runtime grant table and therefore no
  // grant to revoke. Normal upgraded company databases include migration014.
  const present=(await c.query("SELECT to_regclass('integration_runtime_settings') AS relation")).rows[0]?.relation;
  if(!present)return 0;
  // A later resume must not revive an authorization reviewed before this
  // account change. Clear its scopes even when an older grant is already paused.
  const paused=await c.query('UPDATE integration_runtime_settings SET paused=true,reads_enabled=false,writes_enabled=false,orders_enabled=false,version=version+1,updated_at=now() WHERE authorized_by=$1 AND (paused=false OR reads_enabled OR writes_enabled OR orders_enabled)',[userId]);
  return paused.rowCount??0;
 }
 async updatePermissions(rawId:string,raw:unknown,actor:Actor,key:string|undefined):Promise<UserPermissionsResult>{
  if(actor.role!=='admin')throw new ForbiddenException('Bu işlem için yönetici yetkisi gerekli.');
  const id=canonicalUuid(z.string().uuid().parse(rawId)),input=userPermissionsSchema.parse(raw);
  const operationKey=key===undefined?undefined:z.string().uuid().parse(key);
  const intent={accessVersion:input.accessVersion,capabilityOverrides:normalizeCapabilityOverrides(input.capabilityOverrides)};
  return this.db.tx(async c=>{
   await c.query(userManagementLock);await this.currentAdmin(c,actor);
   return idempotent(c,`user-permissions:${canonicalUuid(actor.id)}:${id}`,operationKey,intent,async()=>{
    const row=(await c.query('SELECT id,email,name,role,active,capability_overrides,access_version FROM users WHERE id=$1 FOR UPDATE',[id])).rows[0];
    if(!row)throw new NotFoundException('Kullanıcı bulunamadı.');
    if(row.access_version!==intent.accessVersion)throw new ConflictException({code:'USER_ACCESS_CHANGED',message:'Kullanıcının erişimi değişti. Güncel izinleri yeniden inceleyin.'});
    const before=this.permissionUser(row);
    if(JSON.stringify(before.capabilityOverrides)===JSON.stringify(intent.capabilityOverrides))return {user:before,changed:false,revokedSessions:0};
    await c.query('UPDATE users SET capability_overrides=$2,access_version=access_version+1 WHERE id=$1',[id,intent.capabilityOverrides===null?null:JSON.stringify(intent.capabilityOverrides)]);
    const pausedIntegrations=await this.pauseAuthorizedIntegrations(c,id);
    const revoked=await c.query('DELETE FROM sessions WHERE user_id=$1',[id]),revokedSessions=revoked.rowCount??0;
    const after=this.permissionUser({...row,capability_overrides:intent.capabilityOverrides,access_version:row.access_version+1});
    await audit(c,canonicalUuid(actor.id),'users.permissions',id,{before:{capabilityOverrides:before.capabilityOverrides,capabilities:before.capabilities,accessVersion:before.accessVersion},after:{capabilityOverrides:after.capabilityOverrides,capabilities:after.capabilities,accessVersion:after.accessVersion},revokedSessions,...(pausedIntegrations?{pausedIntegrations}:{})});
    return {user:after,changed:true,revokedSessions};
   });
  });
 }
 private async currentAdmin(c:Tx,actor:Actor){
  const current=(await c.query('SELECT role,active FROM users WHERE id=$1 FOR UPDATE',[canonicalUuid(actor.id)])).rows[0];
  if(!current?.active||current.role!=='admin')throw new ForbiddenException('Bu işlem için aktif yönetici yetkisi gerekli.');
 }
 async updateUserAccess(id:string,raw:unknown,actor:Actor,key:string|undefined):Promise<UserAccessResult>{
  if(actor.role!=='admin')throw new ForbiddenException('Bu işlem için yönetici yetkisi gerekli.');
  id=canonicalUuid(z.string().uuid().parse(id));
  const input=userAccessSchema.parse(raw),operationKey=key===undefined?undefined:z.string().uuid().parse(key);
  return this.db.tx(async c=>{
   // Serialize every supported user-management write, including concurrent
   // administrator demotions, before checking current authority and admin count.
   await c.query(userManagementLock);await this.currentAdmin(c,actor);
   return idempotent(c,`user-access:${canonicalUuid(actor.id)}:${id}`,operationKey,input,async()=>{
    const row=(await c.query('SELECT id,email,name,role,active FROM users WHERE id=$1 FOR UPDATE',[id])).rows[0] as ManagedUser|undefined;
    if(!row)throw new NotFoundException('Kullanıcı bulunamadı.');
    const after={role:input.role??row.role,active:input.active??row.active};
    if(after.role===row.role&&after.active===row.active)return {user:row,changed:false,revokedSessions:0};
    if(row.active&&row.role==='admin'&&(!after.active||after.role!=='admin')){
     const remaining=(await c.query("SELECT count(*)::int AS count FROM users WHERE active=true AND role='admin' AND id<>$1",[id])).rows[0].count;
     if(remaining===0)throw new ConflictException('Son aktif yönetici kapatılamaz veya operatöre dönüştürülemez. Önce başka bir aktif yönetici atayın.');
    }
    await c.query('UPDATE users SET role=$2,active=$3,access_version=access_version+1 WHERE id=$1',[id,after.role,after.active]);
    const pausedIntegrations=await this.pauseAuthorizedIntegrations(c,id);
    const revoked=await c.query('DELETE FROM sessions WHERE user_id=$1',[id]);
    const revokedSessions=revoked.rowCount??0;
    await audit(c,canonicalUuid(actor.id),'users.access',id,{before:{role:row.role,active:row.active},after,revokedSessions,...(pausedIntegrations?{pausedIntegrations}:{})});
    return {user:{...row,...after},changed:true,revokedSessions};
   });
  });
 }
 async createUser(raw:unknown,actor:Actor){
  const i=z.object({email:z.string().email().transform(x=>x.toLowerCase()),name:z.string().min(2).max(100),password:passwordSchema,role:z.enum(['admin','operator'])}).strict().parse(raw);
  if(actor.role!=='admin')throw new ForbiddenException();const id=randomUUID();const passwordHash=await argon2.hash(i.password,{type:argon2.argon2id});
  await this.db.tx(async c=>{await c.query(userManagementLock);await this.currentAdmin(c,actor);await c.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)',[id,i.email,i.name,passwordHash,i.role]);await audit(c,canonicalUuid(actor.id),'users.create',id,{email:i.email,role:i.role});});return {id,email:i.email,name:i.name,role:i.role};
 }
}
