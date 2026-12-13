import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import * as argon2 from 'argon2';
import type {INestApplication} from '@nestjs/common';
import {Db} from '../src/db.js';
import {settings} from '../src/config.js';
const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true';
const db=new Db();let app:INestApplication|undefined,base='',cookie='',csrf='';
const password=randomUUID()+randomUUID(),email=`http-${randomUUID()}@example.invalid`;
before(async()=>{
 if(!enabled)return;assert.match(new URL(settings.databaseUrl).pathname,/^\/zentra_test_/);
 await db.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)',[randomUUID(),email,'HTTP test',await argon2.hash(password), 'admin']);
 process.env.ZENTRA_NO_LISTEN='true';const {bootstrap}=await import('../src/main.js');app=await bootstrap(0);base=(await app.getUrl())+'/api';
 const response=await fetch(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json',Origin:'http://127.0.0.1:3000'},body:JSON.stringify({email,password})});
 assert.equal(response.status,201);cookie=response.headers.get('set-cookie')!.split(';')[0];csrf=(await response.json()).csrfToken;
});
after(async()=>{await app?.close();await db.onModuleDestroy();});
test('admin API requires a session and mutation CSRF; untrusted origin is rejected',{skip:!enabled},async()=>{
 assert.equal((await fetch(base+'/products')).status,401);
 assert.equal((await fetch(base+'/products',{method:'POST',headers:{'Content-Type':'application/json',Cookie:cookie},body:'{}'})).status,403);
 assert.equal((await fetch(base+'/products',{method:'POST',headers:{'Content-Type':'application/json',Cookie:cookie,'X-CSRF-Token':csrf,Origin:'https://untrusted.invalid'},body:'{}'})).status,403);
});
test('operator cannot change physical stock or manage users',{skip:!enabled},async()=>{
 const opEmail=`operator-${randomUUID()}@example.invalid`;
 const create=await fetch(base+'/users',{method:'POST',headers:{'Content-Type':'application/json',Cookie:cookie,'X-CSRF-Token':csrf},body:JSON.stringify({name:'Operator',email:opEmail,password,role:'operator'})});assert.equal(create.status,201);
 const login=await fetch(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:opEmail,password})});const opCookie=login.headers.get('set-cookie')!.split(';')[0],op=(await login.json());
 assert.equal((await fetch(base+'/users',{headers:{Cookie:opCookie}})).status,403);
 assert.equal((await fetch(base+'/products',{method:'POST',headers:{'Content-Type':'application/json',Cookie:opCookie,'X-CSRF-Token':op.csrfToken,'Idempotency-Key':randomUUID()},body:JSON.stringify({name:'Unauthorized opening stock',brand:'Test',category:'Test',modelCode:randomUUID(),variants:[{sku:randomUUID(),barcode:randomUUID(),priceCents:100,initialStock:50}]})})).status,403);
 assert.equal((await fetch(base+`/inventory/${randomUUID()}/adjust`,{method:'POST',headers:{'Content-Type':'application/json',Cookie:opCookie,'X-CSRF-Token':op.csrfToken,'Idempotency-Key':randomUUID()},body:JSON.stringify({delta:1,reason:'Unauthorized adjustment'})})).status,403);
});
test('a concurrent idempotency lock timeout is retryable, never a definitive checkout rejection',{skip:!enabled},async()=>{
 const c=await db.pool.connect(),key=randomUUID();
 try {
  await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`checkout:${key}`]);
  const response=await fetch(base+'/store/checkout',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify({items:[{variantId:randomUUID(),quantity:1}]})});
  assert.equal(response.status,503);assert.match((await response.json()).message,/Aynı işlem anahtarıyla/);
 } finally {await c.query('ROLLBACK');c.release();}
});
async function adminPost(path:string,body:unknown,key=randomUUID()){
 return fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',Cookie:cookie,'X-CSRF-Token':csrf,'Idempotency-Key':key},body:JSON.stringify(body)});
}
async function httpProduct(stock:number){
 const suffix=randomUUID();
 const response=await adminPost('/products',{name:'HTTP UUID inventory fixture',brand:'MiXeD Brand',category:'Test',modelCode:suffix,images:['/images/velvet-emerald.jpg'],variants:[{sku:`SKU-${suffix}`,barcode:`AbC-${suffix}`,priceCents:100,initialStock:stock}]});assert.equal(response.status,201);
 const product=await response.json();const publish=await adminPost(`/products/${product.id}/publish`,{channel:'website',publish:true});assert.equal(publish.status,201);return product;
}
test('idempotency conflict has an allowlisted code while genuine stock rejection remains distinct',{skip:!enabled},async()=>{
 const p=await httpProduct(2),id=p.variants[0].id,key=randomUUID();
 const create=(quantity:number,operationKey=key)=>fetch(base+'/store/checkout',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':operationKey},body:JSON.stringify({items:[{variantId:id.toUpperCase(),quantity}]})});
 const first=await create(1);assert.equal(first.status,201);const sale=await first.json();
 const conflict=await create(2);assert.equal(conflict.status,409);const error=await conflict.json();assert.equal(error.code,'IDEMPOTENCY_CONFLICT');assert.deepEqual(Object.keys(error).sort(),['code','message']);
 const outOfStock=await create(2,randomUUID());assert.equal(outOfStock.status,409);assert.equal((await outOfStock.json()).code,undefined);
 const replay=await create(1);assert.equal(replay.status,201);assert.equal((await replay.json()).id,sale.id);
 const b=(await db.query('SELECT * FROM inventory_balances WHERE variant_id=$1',[id])).rows[0];assert.equal(b.balance,2);assert.equal(b.reserved,1);
 assert.equal(Number((await db.query('SELECT count(*) AS n FROM inventory_reservations WHERE sale_id=$1',[sale.id])).rows[0].n),1);
});
test('uppercase HTTP route UUIDs share stock and publication operation scopes',{skip:!enabled},async()=>{
 const p=await httpProduct(10),id=p.variants[0].id,key=randomUUID(),body={quantity:2,reason:'Original route safety buffer'};
 assert.equal((await adminPost(`/inventory/${id}/safety`,body,key)).status,201);
 assert.equal((await adminPost(`/inventory/${id}/safety`,{quantity:3,reason:'A newer route safety buffer'})).status,201);
 const retry=await adminPost(`/inventory/${id.toUpperCase()}/safety`,body,key);assert.equal(retry.status,201);assert.equal((await retry.json()).safety,2);
 assert.equal((await db.query('SELECT safety FROM inventory_balances WHERE variant_id=$1',[id])).rows[0].safety,3);
 const adjustKey=randomUUID(),adjustBody={delta:1,reason:'One route stock adjustment'};
 assert.equal((await adminPost(`/inventory/${id}/adjust`,adjustBody,adjustKey)).status,201);assert.equal((await adminPost(`/inventory/${id.toUpperCase()}/adjust`,adjustBody,adjustKey)).status,201);
 assert.equal((await db.query('SELECT balance FROM inventory_balances WHERE variant_id=$1',[id])).rows[0].balance,11);
 const publishKey=randomUUID(),publishBody={channel:'website',publish:true};
 assert.equal((await adminPost(`/products/${p.id}/publish`,publishBody,publishKey)).status,201);assert.equal((await adminPost(`/products/${p.id}/publish`,{channel:'website',publish:false})).status,201);
 assert.equal((await adminPost(`/products/${p.id.toUpperCase()}/publish`,publishBody,publishKey)).status,201);
 const fetched=await fetch(base+`/products/${p.id}`,{headers:{Cookie:cookie}});const product=await fetched.json();assert.equal(product.websitePublished,false);assert.equal(product.brand,'MiXeD Brand');assert.equal(product.variants[0].barcode,p.variants[0].barcode);
});
test('staff access endpoint enforces session, CSRF and current role, revokes login and preserves typed replay conflict',{skip:!enabled},async()=>{
 const targetEmail=`access-http-${randomUUID()}@example.invalid`;
 const create=await adminPost('/users',{name:'Access HTTP operator',email:targetEmail,password,role:'operator'});
 assert.equal(create.status,201);const target=await create.json();
 const login=await fetch(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:targetEmail,password})});
 assert.equal(login.status,201);const opCookie=login.headers.get('set-cookie')!.split(';')[0],op=await login.json();
 const key=randomUUID(),path=`/users/${target.id}/access`,body=JSON.stringify({active:false});
 const headers={'Content-Type':'application/json',Cookie:cookie,'X-CSRF-Token':csrf,'Idempotency-Key':key};
 assert.equal((await fetch(base+path,{method:'PATCH',headers:{'Content-Type':'application/json'},body})).status,401);
 assert.equal((await fetch(base+path,{method:'PATCH',headers:{'Content-Type':'application/json',Cookie:cookie,'Idempotency-Key':key},body})).status,403);
 assert.equal((await fetch(base+path,{method:'PATCH',headers:{...headers,Origin:'https://untrusted.invalid'},body})).status,403);
 assert.equal((await fetch(base+path,{method:'PATCH',headers:{...headers,Cookie:opCookie,'X-CSRF-Token':op.csrfToken},body})).status,403);
 const changed=await fetch(base+path,{method:'PATCH',headers,body});assert.equal(changed.status,200);const result=await changed.json();
 assert.equal(result.user.id,target.id);assert.equal(result.user.active,false);assert.equal(result.revokedSessions,1);
 assert.deepEqual(Object.keys(result.user).sort(),['active','email','id','name','role']);
 assert.equal((await fetch(base+'/auth/me',{headers:{Cookie:opCookie}})).status,401);
 assert.equal((await fetch(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:targetEmail,password})})).status,401);
 const replay=await fetch(base+`/users/${target.id.toUpperCase()}/access`,{method:'PATCH',headers,body});assert.equal(replay.status,200);assert.deepEqual(await replay.json(),result);
 const conflict=await fetch(base+path,{method:'PATCH',headers,body:JSON.stringify({active:true})});assert.equal(conflict.status,409);assert.equal((await conflict.json()).code,'IDEMPOTENCY_CONFLICT');
 assert.equal((await fetch(base+'/users/not-a-uuid/access',{method:'PATCH',headers,body})).status,400);
 assert.equal((await fetch(base+`/users/${randomUUID()}/access`,{method:'PATCH',headers:{...headers,'Idempotency-Key':randomUUID()},body})).status,404);
});
test('session reads do not consume credential-attempt quota, while repeated login remains limited',{skip:!enabled},async()=>{
 for(let n=0;n<25;n++){
  assert.equal((await fetch(base+'/auth/me',{headers:{Cookie:cookie}})).status,200);
  assert.equal((await fetch(base+'/auth/status')).status,200);
 }
 let limited=false;
 for(let n=0;n<21;n++){
  const response=await fetch(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  if(response.status===429){limited=true;break;}
  assert.equal(response.status,400);
 }
 assert.equal(limited,true);
 assert.equal((await fetch(base+'/auth/me',{headers:{Cookie:cookie}})).status,200);
});
test('logout invalidates the server session; malformed UUID is a safe 400',{skip:!enabled},async()=>{
 assert.equal((await fetch(base+'/products/not-a-uuid',{headers:{Cookie:cookie}})).status,400);
 const res=await fetch(base+'/auth/logout',{method:'POST',headers:{Cookie:cookie,'X-CSRF-Token':csrf}});assert.equal(res.status,201);assert.equal((await fetch(base+'/auth/me',{headers:{Cookie:cookie}})).status,401);
});
