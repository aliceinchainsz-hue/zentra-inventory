// Resume only the receipt assertion after the completed fault/retry checkpoint.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
const [runtimeRoot,profileFile,priorFile,outFile]=process.argv.slice(2);
const prior=JSON.parse(await fs.readFile(priorFile,'utf8'));assert.equal(prior.checks.length,10);assert.match(prior.failure,/expiresAt/);
const {loadProfile,apiEnvironment}=await import(pathToFileURL(path.join(runtimeRoot,'scripts/local/profile.mjs')).href),profile=await loadProfile(profileFile);
assert.equal(profile.ephemeralTest,true);assert.equal(profile.database.name,'nhinv_integrity_test');
for(const key of Object.keys(process.env))delete process.env[key];Object.assign(process.env,await apiEnvironment(profile),{STORE_CLOSED_PREVIEW:'false'});
createRequire(path.join(runtimeRoot,'apps/api/package.json'))('reflect-metadata');
const {Db}=await import(pathToFileURL(path.join(runtimeRoot,'apps/api/dist/db.js')).href),db=new Db();
const {CheckoutService}=await import(pathToFileURL(path.join(runtimeRoot,'apps/api/dist/checkout.js')).href);
const report={...prior,priorFailedReport:priorFile,resumedAt:new Date().toISOString(),resumeReason:'Direct service Date and JSON receipt date serialize identically; retain ten completed checks and verify only missing receipt/state assertion.'};delete report.failure;
try{
 async function digest(){const hash=createHash('sha256'),tables=(await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;for(const {tablename} of tables){assert.match(tablename,/^[a-z_]+$/);for(const row of (await db.query('SELECT row_to_json(t)::text AS row FROM '+tablename+' t ORDER BY row_to_json(t)::text COLLATE "C"')).rows)hash.update(tablename+'\0'+row.row+'\n');}return hash.digest('hex');}
 const sales=(await db.query('SELECT * FROM sales')).rows;assert.equal(sales.length,1);const sale=sales[0];assert.equal(sale.status,'paid');
 const checkout=(await db.query("SELECT response FROM idempotency_records WHERE scope='checkout' AND response->>'id'=$1",[sale.id])).rows;assert.equal(checkout.length,1);
 const payment=(await db.query('SELECT key,response FROM idempotency_records WHERE scope=$1',['test-payment:'+sale.id])).rows;assert.equal(payment.length,1);
 const before=await digest(),result=await new CheckoutService(db).complete(sale.id,{token:checkout[0].response.token,outcome:'success'},payment[0].key);
 assert.deepEqual(result,payment[0].response);assert.deepEqual(JSON.parse(JSON.stringify({id:sale.id,status:sale.status,totalCents:sale.total_cents,expiresAt:sale.expires_at,paymentMode:'test'})),result);
 assert.equal(await digest(),before);assert.equal((await db.query("SELECT count(*)::int AS n FROM inventory_movements WHERE kind='website_sale'")).rows[0].n,1);
 const stock=(await db.query('SELECT balance,reserved FROM inventory_balances')).rows;assert.deepEqual(stock,[{balance:11,reserved:0}]);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM inventory_balances b WHERE b.balance<>(SELECT coalesce(sum(delta),0) FROM inventory_movements WHERE variant_id=b.variant_id) OR b.reserved<>(SELECT coalesce(sum(reserved_delta),0) FROM inventory_movements WHERE variant_id=b.variant_id)')).rows[0].n,0);
 const imageRoot=path.join(profile.filesRoot,profile.companyId,'images');report.photos=[];for(const name of (await fs.readdir(imageRoot)).sort()){const bytes=await fs.readFile(path.join(imageRoot,name));report.photos.push({url:'/images/'+name,sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length});}
 report.checks.push('order-fault-rollback-and-paid-retry-checkpoint-retained-json-receipt-replay-debits-once');report.sourceDataHash=before;report.saleId=sale.id;report.variantId=(await db.query('SELECT id FROM variants')).rows[0].id;report.productId=(await db.query('SELECT id FROM products')).rows[0].id;report.status='PASS_BOUNDED_IMAGE_STOCK_ORDER_FAULT_PATHS';
}catch(error){report.status='FAILED';report.failure=error.message;process.exitCode=1;console.error(error.stack);}
finally{await db.onModuleDestroy();report.completedAt=new Date().toISOString();await fs.writeFile(outFile,JSON.stringify(report,null,2));console.log(JSON.stringify(report));}
