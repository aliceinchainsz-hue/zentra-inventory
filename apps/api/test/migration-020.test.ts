import {testDatabasePort} from './integration-test-port.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import pg from 'pg';
import {settings} from '../src/config.js';

const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true';
const MIGRATION='020_suppliers.sql';

/** Runs in a throw-away schema: migrations before 020, legacy data, then 020 itself. */
async function legacySchema(run:(c:pg.Pool,apply:()=>Promise<void>)=>Promise<void>){
 assert.match(new URL(settings.databaseUrl).pathname,/^\/zentra_test_[0-9]+$/);
 const schema='zn_mig20_'+randomUUID().replaceAll('-',''),admin=new pg.Pool({connectionString:settings.databaseUrl});let pool:pg.Pool|undefined,created=false;
 try{
  const actual=(await admin.query('SELECT host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];assert.equal(actual.host,'127.0.0.1');assert.equal(actual.port,testDatabasePort());
  await admin.query('CREATE SCHEMA '+schema);created=true;pool=new pg.Pool({connectionString:settings.databaseUrl,max:2,options:'-c search_path='+schema});
  const dir=new URL('../migrations/',import.meta.url),names=(await readdir(dir)).filter(name=>name.endsWith('.sql')).sort();
  assert.ok(names.includes(MIGRATION));
  for(const name of names.filter(name=>name<MIGRATION))await pool.query(await readFile(new URL(name,dir),'utf8'));
  const p=pool;await run(p,async()=>{await p.query(await readFile(new URL(MIGRATION,dir),'utf8'));});
 }finally{try{await pool?.end();}finally{assert.match(schema,/^zn_mig20_[a-f0-9]{32}$/);try{if(created)await admin.query('DROP SCHEMA '+schema+' CASCADE');}finally{await admin.end();}}}
}
async function details(c:pg.Pool,actor:string,supplier:string){
 const product=randomUUID(),id=randomUUID();
 await c.query("INSERT INTO products(id,name,brand,category,model_code,status) VALUES($1,'SYNTHETIC migration product','ZN','Test',$2,'draft')",[product,randomUUID()]);
 await c.query("INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin) VALUES($1,$2,$3,$4,'{}',1000,1000,20,'TR')",[id,product,'MIG20-'+id,'020'+id.slice(0,8)]);
 await c.query('INSERT INTO inventory_variant_details(variant_id,supplier,version,updated_by) VALUES($1,$2,3,$3)',[id,supplier,actor]);
 return id;
}

test('migration 020 backfills one supplier per distinct name and links existing details without changing them',{skip:!enabled},async()=>legacySchema(async(c,apply)=>{
 const actor=randomUUID();await c.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,'SYNTHETIC migration user','not-a-login-hash','admin')",[actor,actor+'@example.invalid']);
 const a1=await details(c,actor,'Alpha Textiles'),a2=await details(c,actor,'  alpha textiles '),b=await details(c,actor,'Beta Supply'),none=await details(c,actor,'');
 const before=(await c.query('SELECT variant_id,supplier,version,updated_at FROM inventory_variant_details ORDER BY variant_id')).rows;
 await apply();
 const suppliers=(await c.query('SELECT name,active,version FROM inventory_suppliers ORDER BY name')).rows;
 assert.deepEqual(suppliers,[{name:'Alpha Textiles',active:true,version:1},{name:'Beta Supply',active:true,version:1}]);
 const link=async(id:string)=>(await c.query('SELECT s.name FROM inventory_variant_details d LEFT JOIN inventory_suppliers s ON s.id=d.supplier_id WHERE d.variant_id=$1',[id])).rows[0].name;
 assert.equal(await link(a1),'Alpha Textiles');assert.equal(await link(a2),'Alpha Textiles');assert.equal(await link(b),'Beta Supply');assert.equal(await link(none),null);
 assert.deepEqual((await c.query('SELECT variant_id,supplier,version,updated_at FROM inventory_variant_details ORDER BY variant_id')).rows,before,'text, version and timestamps are untouched');
 // Later writes keep the link in step with the text.
 await c.query("UPDATE inventory_variant_details SET supplier='BETA SUPPLY' WHERE variant_id=$1",[a1]);assert.equal(await link(a1),'Beta Supply');
 await c.query("UPDATE inventory_variant_details SET supplier='Gamma' WHERE variant_id=$1",[a1]);assert.equal(await link(a1),null);
 await c.query("UPDATE inventory_variant_details SET supplier_id=(SELECT id FROM inventory_suppliers WHERE name='Beta Supply') WHERE variant_id=$1",[none]);assert.equal(await link(none),null,'a link must match the text');
 await assert.rejects(c.query("INSERT INTO inventory_suppliers(name) VALUES('ALPHA TEXTILES')"),/inventory_suppliers_name_key/);
 await assert.rejects(c.query("INSERT INTO inventory_suppliers(name) VALUES(' padded ')"),/check/i);
}));

test('migration 020 applies cleanly to a database without any supplier text',{skip:!enabled},async()=>legacySchema(async(c,apply)=>{
 await apply();
 assert.equal((await c.query('SELECT count(*)::int AS n FROM inventory_suppliers')).rows[0].n,0);
}));
