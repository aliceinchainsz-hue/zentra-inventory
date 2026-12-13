// Bounded fault injection: no live server, provider, real account or volume fill.
import assert from 'node:assert/strict';
import * as fsNamespace from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {mock} from 'node:test';
const fs={...fsNamespace},rawOpen=fsNamespace.open,rawRename=fsNamespace.rename,[runtimeRoot,profileFile,outFile]=process.argv.slice(2);
const {loadProfile,apiEnvironment}=await import(pathToFileURL(path.join(runtimeRoot,'scripts/local/profile.mjs')).href);
const profile=await loadProfile(profileFile);assert.equal(profile.ephemeralTest,true);assert.match(profile.base,/integrity-/);
const environment=await apiEnvironment(profile);assert.equal(profile.database.name,'nhinv_integrity_test');
for(const key of Object.keys(process.env))delete process.env[key];Object.assign(process.env,environment,{STORE_CLOSED_PREVIEW:'false'});
const require=createRequire(path.join(runtimeRoot,'apps/api/package.json'));require('reflect-metadata');
const report={format:'zn-integrity-data-paths-v1',startedAt:new Date().toISOString(),syntheticOnly:true,physicalDiskFilled:false,liveServerStarted:false,checks:[]};
const pass=name=>{report.checks.push(name);console.log('PASS '+name);};
let fault='',db;
const injected=()=>Object.assign(new Error('Synthetic disk-full fault'),{code:'ENOSPC'});
const moduleMock=mock.module('node:fs/promises',{exports:{...fs,default:{...fs},
 open:async(...args)=>{const handle=await rawOpen(...args);if(!String(args[0]).includes('.upload-'))return handle;return new Proxy(handle,{get(target,key){if(key==='writeFile')return async bytes=>{if(fault==='write'){fault='';await target.write(bytes.subarray(0,Math.floor(bytes.length/2)));throw injected();}return target.writeFile(bytes);};if(key==='sync')return async()=>{if(fault==='sync'){fault='';throw injected();}return target.sync();};const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;}});},
 rename:async(...args)=>{if(fault==='rename'&&String(args[0]).includes('.upload-')){fault='';throw injected();}return rawRename(...args);}
}});
try{
 const {Db}=await import(pathToFileURL(path.join(runtimeRoot,'apps/api/dist/db.js')).href);db=new Db();
 const {ManagedImagesService}=await import(pathToFileURL(path.join(runtimeRoot,'apps/api/dist/managed-images.js')).href);
 const {CatalogService}=await import(pathToFileURL(path.join(runtimeRoot,'apps/api/dist/catalog.js')).href);
 const {ProductEditsService}=await import(pathToFileURL(path.join(runtimeRoot,'apps/api/dist/product-edits.js')).href);
 const {InventoryService}=await import(pathToFileURL(path.join(runtimeRoot,'apps/api/dist/inventory.js')).href);
 const {CheckoutService}=await import(pathToFileURL(path.join(runtimeRoot,'apps/api/dist/checkout.js')).href);
 const imageService=new ManagedImagesService(db),imageRoot=path.join(profile.filesRoot,profile.companyId,'images'),retained=path.join(profile.filesRoot,profile.companyId,'images-capacity-fixture-retained');
 const files=(await fs.readdir(retained)).filter(v=>v.endsWith('.png')).slice(0,3),photos=[];
 for(const [index,mode] of ['write','sync','rename'].entries()){
  const bytes=await fs.readFile(path.join(retained,files[index])),before=await fs.readdir(imageRoot);
  fault=mode;await assert.rejects(imageService.save(bytes,'image/png'),e=>e.code==='ENOSPC');
  assert.deepEqual(await fs.readdir(imageRoot),before);pass('image-'+mode+'-failure-publishes-no-partial-file');
  const saved=await imageService.save(bytes,'image/png');assert.equal(createHash('sha256').update(await fs.readFile(path.join(imageRoot,path.basename(saved.url)))).digest('hex'),saved.sha256);
  assert.deepEqual(await imageService.save(bytes,'image/png'),saved);photos.push(saved);pass('image-'+mode+'-retry-is-complete-and-deduplicated');
 }
 const beforeImages=await fs.readdir(imageRoot);await assert.rejects(imageService.save(Buffer.alloc(10*1024*1024+1),'image/png'));await assert.rejects(imageService.save(Buffer.from('truncated-png'),'image/png'));assert.deepEqual(await fs.readdir(imageRoot),beforeImages);pass('oversize-and-truncated-image-rejected-before-storage');
 const actor={id:randomUUID(),email:'integrity@synthetic.invalid',name:'Synthetic integrity actor',role:'admin'};
 await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,'synthetic-no-login','admin')",[actor.id,actor.email,actor.name]);
 const catalog=new CatalogService(db),edits=new ProductEditsService(db),inventory=new InventoryService(db),checkout=new CheckoutService(db);
 const product=await catalog.create({name:'Integrity fixture',brand:'Synthetic',category:'Test',modelCode:'INTEGRITY-'+randomUUID().slice(0,8),images:[photos[0].url],variants:[{sku:'SYN-'+randomUUID(),barcode:'000'+randomUUID(),priceCents:10000,initialStock:10}]},actor,randomUUID());
 const productId=product.id,variantId=product.variants[0].id;
 async function digest(){const hash=createHash('sha256'),tables=(await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;for(const {tablename} of tables){assert.match(tablename,/^[a-z_]+$/);const rows=(await db.query('SELECT row_to_json(t)::text AS row FROM '+tablename+' t ORDER BY row_to_json(t)::text COLLATE "C"')).rows;for(const row of rows)hash.update(tablename+'\0'+row.row+'\n');}return hash.digest('hex');}
 async function failAudit(action,work){await db.query("CREATE FUNCTION integrity_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='"+action+"' THEN RAISE EXCEPTION 'synthetic disk full' USING ERRCODE='53100'; END IF; RETURN NEW; END; $$");await db.query('CREATE TRIGGER integrity_fail_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION integrity_fail_audit()');try{await work();}finally{await db.query('DROP TRIGGER integrity_fail_audit ON audit_logs');await db.query('DROP FUNCTION integrity_fail_audit()');}}
 const version=(await db.query('SELECT version FROM products WHERE id=$1',[productId])).rows[0].version,key=randomUUID(),beforeEdit=await digest(),edit={images:[photos[1].url],version};
 await failAudit('product.edit',async()=>{await assert.rejects(edits.update(productId,edit,actor,key),e=>e.code==='53100');assert.equal(await digest(),beforeEdit);});
 const edited=await edits.update(productId,edit,actor,key);assert.deepEqual(await edits.update(productId,edit,actor,key),edited);assert.deepEqual((await db.query('SELECT images FROM products WHERE id=$1',[productId])).rows[0].images,[photos[1].url]);pass('photo-reference-change-rolls-back-on-db-fault-and-retries-once');
 await edits.update(productId,{images:[],version:edited.afterVersion},actor,randomUUID());assert.deepEqual((await db.query('SELECT images FROM products WHERE id=$1',[productId])).rows[0].images,[]);for(const photo of photos)assert.equal(createHash('sha256').update(await fs.readFile(path.join(imageRoot,path.basename(photo.url)))).digest('hex'),photo.sha256);pass('photo-reference-removal-keeps-original-bytes-for-preservation-and-backup');
 const adjustKey=randomUUID(),adjust={delta:3,reason:'Synthetic integrity adjustment'},beforeAdjust=await digest();
 await failAudit('stock.adjust',async()=>{await assert.rejects(inventory.adjust(variantId,adjust,actor,adjustKey),e=>e.code==='53100');assert.equal(await digest(),beforeAdjust);});
 const adjusted=await inventory.adjust(variantId,adjust,actor,adjustKey);assert.equal(adjusted.balance,13);assert.deepEqual(await inventory.adjust(variantId,adjust,actor,adjustKey),adjusted);pass('stock-late-disk-full-rolls-back-ledger-audit-and-operation-key-retry-once');
 await catalog.publish(productId,{channel:'website',publish:true},actor,randomUUID());
 const sale=await checkout.create({items:[{variantId,quantity:2}]},randomUUID()),paymentKey=randomUUID(),payment={token:sale.token,outcome:'success'},beforePayment=await digest();
 await db.query("CREATE FUNCTION integrity_fail_sale() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status='paid' THEN RAISE EXCEPTION 'synthetic disk full' USING ERRCODE='53100'; END IF; RETURN NEW; END; $$");await db.query('CREATE TRIGGER integrity_fail_sale BEFORE UPDATE ON sales FOR EACH ROW EXECUTE FUNCTION integrity_fail_sale()');
 try{await assert.rejects(checkout.complete(sale.id,payment,paymentKey),e=>e.code==='53100');assert.equal(await digest(),beforePayment);}finally{await db.query('DROP TRIGGER integrity_fail_sale ON sales');await db.query('DROP FUNCTION integrity_fail_sale()');}
 const paid=await checkout.complete(sale.id,payment,paymentKey),afterPaid=await digest();assert.equal(paid.status,'paid');assert.deepEqual(await checkout.complete(sale.id,payment,paymentKey),JSON.parse(JSON.stringify(paid)));assert.equal(await digest(),afterPaid);assert.equal((await db.query('SELECT balance,reserved FROM inventory_balances WHERE variant_id=$1',[variantId])).rows[0].balance,11);pass('order-late-disk-full-rolls-back-reservation-and-stock-retry-debits-once');
 assert.equal((await db.query('SELECT count(*)::int AS n FROM inventory_balances b WHERE b.balance<>(SELECT coalesce(sum(delta),0) FROM inventory_movements WHERE variant_id=b.variant_id) OR b.reserved<>(SELECT coalesce(sum(reserved_delta),0) FROM inventory_movements WHERE variant_id=b.variant_id)')).rows[0].n,0);
 report.sourceDataHash=await digest();report.photos=photos;report.productId=productId;report.saleId=sale.id;report.variantId=variantId;report.status='PASS_BOUNDED_IMAGE_STOCK_ORDER_FAULT_PATHS';
}catch(error){report.status='FAILED';report.failure=error.message;console.error(error.stack);process.exitCode=1;}
finally{moduleMock.restore();await db?.onModuleDestroy();report.completedAt=new Date().toISOString();await fs.writeFile(outFile,JSON.stringify(report,null,2));console.log(JSON.stringify(report));}
