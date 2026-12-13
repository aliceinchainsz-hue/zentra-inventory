import path from 'node:path';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {loadProfile,apiEnvironment,codeRoot} from './profile.mjs';
const profile=await loadProfile(process.argv[2]);assert.equal(profile.ephemeralTest,true);assert.equal(profile.database.name,'nhinv_test');
const env=await apiEnvironment(profile);for(const key of Object.keys(process.env))delete process.env[key];Object.assign(process.env,env,{STORE_CLOSED_PREVIEW:'false'});
const {Db}=await import(pathToFileURL(path.join(codeRoot,'apps/api/dist/db.js')).href),{CheckoutService}=await import(pathToFileURL(path.join(codeRoot,'apps/api/dist/checkout.js')).href),db=new Db();
try{const actual=(await db.query('SELECT current_database() AS name')).rows[0];assert.equal(actual.name,'nhinv_test');const variantId=process.argv[3];assert.match(variantId,/^[a-f0-9-]{36}$/);await db.query("UPDATE products SET website_published=true,status='active' WHERE id=(SELECT product_id FROM variants WHERE id=$1)",[variantId]);const checkout=new CheckoutService(db),sale=await checkout.create({items:[{variantId,quantity:2}]},randomUUID());await checkout.complete(sale.id,{token:sale.token,outcome:'success'},randomUUID());console.log(JSON.stringify({saleId:sale.id,syntheticPaymentOnly:true}));}finally{await db.onModuleDestroy();}
