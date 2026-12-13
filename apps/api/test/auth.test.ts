import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import type {Request,Response} from 'express';
import {Db} from '../src/db.js';
import {AuthService} from '../src/auth.js';
import {settings} from '../src/config.js';
test('first administrator setup is single-use under concurrency and issues an opaque HttpOnly session',{skip:process.env.ZENTRA_INTEGRATION_TEST!=='true'},async()=>{
 assert.match(new URL(settings.databaseUrl).pathname,/^\/zentra_test_/);
 const schema=`zn_auth_test_${randomUUID().replaceAll('-','')}`,admin=new pg.Pool({connectionString:settings.databaseUrl});
 await admin.query(`CREATE SCHEMA ${schema}`);
 const db=Object.create(Db.prototype) as Db;Object.defineProperty(db,'pool',{value:new pg.Pool({connectionString:settings.databaseUrl,options:`-c search_path=${schema}`})});
 try{
  await db.query(await readFile(new URL('../migrations/001_core.sql',import.meta.url),'utf8'));
  await db.query(await readFile(new URL('../migrations/015_user_permissions.sql',import.meta.url),'utf8'));
  const auth=new AuthService(db),token=(await readFile(settings.setupTokenFile,'utf8')).trim(),cookies:Array<{value:string;options:Record<string,unknown>}>=[];
  const res={cookie(_name:string,value:string,options:Record<string,unknown>){cookies.push({value,options});}} as unknown as Response;
  const input={email:'first@example.invalid',name:'First admin',password:randomUUID()+randomUUID(),token};
  await assert.rejects(()=>auth.setup({...input,token:'x'.repeat(64)},res));assert.equal((await auth.status()).setupRequired,true);
  const results=await Promise.allSettled([auth.setup(input,res),auth.setup(input,res)]);
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal(cookies.length,1);assert.equal(cookies[0].options.httpOnly,true);assert.equal(cookies[0].options.sameSite,'lax');assert.equal(cookies[0].value.length,64);
  const session=await auth.session({cookies:{zn_session:cookies[0].value}} as unknown as Request);assert.equal(session.user.role,'admin');assert.equal((await auth.status()).setupRequired,false);
  const saved=(await db.query('SELECT password_hash FROM users')).rows[0];assert.match(saved.password_hash,/^\$argon2id\$/);assert.notEqual(saved.password_hash,input.password);
 }finally{await db.onModuleDestroy();assert.match(schema,/^zn_auth_test_[0-9a-f]{32}$/);await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
});
