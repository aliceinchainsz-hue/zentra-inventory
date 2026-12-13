import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import * as argon2 from 'argon2';
import { settings,apiRoot } from './config.js';
import { Db } from './db.js';
import { CatalogService } from './catalog.js';
import type { Actor } from './auth.js';
import { validateTestEnvironment } from './test-environment.js';
const config=JSON.parse(await readFile(resolve(apiRoot,'../../.local/test-env.json'),'utf8'));
validateTestEnvironment(config);
if(settings.databaseUrl!==config.databaseUrl)throw new Error('Aktif bağlantı doğrulanmış izole test hedefiyle eşleşmiyor.');
const db=new Db(),catalog=new CatalogService(db);
try{
 const actor:Actor={id:randomUUID(),email:'test@zentra.local',name:'Test Yöneticisi',role:'admin'};
 await db.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5) ON CONFLICT(email) DO UPDATE SET password_hash=excluded.password_hash',[actor.id,actor.email,actor.name,await argon2.hash(config.adminPassword,{type:argon2.argon2id}),actor.role]);
 actor.id=(await db.query('SELECT id FROM users WHERE email=$1',[actor.email])).rows[0].id;
 for(const [n,name,img] of [[1,'Taş detaylı kadife abiye','kadife-1.jpg'],[2,'Drapeli saten abiye','saten-alternative-1.jpg']] as const){
  if((await db.query('SELECT 1 FROM products WHERE model_code=$1',[`ACCEPTANCE-${n}`])).rowCount)continue;
  const p=await catalog.create({name:`TEST · ${name}`,description:'Yerel kabul testine ait örnek ürün. Gerçek satışa açık değildir.',brand:'ZENTRA',category:'Abiye',modelCode:`ACCEPTANCE-${n}`,images:[`/images/${img}`],variants:['S','M','L'].map((beden,i)=>({sku:`ACCEPTANCE-${n}-${beden}`,barcode:`000${n}00${i}`,options:{Beden:beden,Renk:n===1?'Açık mavi':'Yeşil'},priceCents:150000,initialStock:30}))},actor,randomUUID());
  await catalog.publish(p.id as string,{channel:'website',publish:true},actor,randomUUID());
 }
 console.log('İzole kabul testi kullanıcısı ve örnek ürünler hazır.');
}finally{await db.onModuleDestroy();}
