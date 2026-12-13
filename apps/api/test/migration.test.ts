import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Db } from '../src/db.js';
import { settings, apiRoot } from '../src/config.js';
const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true';
test('migration recovers historical multi-line issues without reopening resolved history or releasing unknown suspension',{skip:!enabled},async()=>{
 assert.match(new URL(settings.databaseUrl).pathname,/^\/zentra_test_[0-9]+$/);
 const db=new Db(), c=await db.pool.connect(), schema='migration_'+randomUUID().replaceAll('-','');
 try {
  await c.query('BEGIN');await c.query(`CREATE SCHEMA ${schema}`);await c.query(`SET LOCAL search_path TO ${schema}`);
  for(const name of ['001_core.sql','002_sync.sql','003_orders.sql'])await c.query(await readFile(resolve(apiRoot,'migrations',name),'utf8'));
  const product=randomUUID(),sale=randomUUID(),resolvedIssue=randomUUID(),variants=[randomUUID(),randomUUID(),randomUUID()];
  await c.query("INSERT INTO products(id,name,brand,category,model_code) VALUES($1,'Legacy','Test','Test','LEGACY')",[product]);
  for(const [n,id] of variants.entries()){
   await c.query("INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin) VALUES($1,$2,$3,$3,$4,100,100,10,'TR')",[id,product,String(n),JSON.stringify({size:n})]);
   await c.query('INSERT INTO inventory_balances(variant_id,balance,suspended) VALUES($1,0,true)',[id]);
  }
  await c.query("INSERT INTO sales(id,channel,status,total_cents) VALUES($1,'website','needs_review',200)",[sale]);
  for(const id of variants.slice(0,2))await c.query('INSERT INTO sale_lines(id,sale_id,variant_id,quantity,unit_price_cents,applied_quantity) VALUES($1,$2,$3,1,100,1)',[randomUUID(),sale,id]);
  await c.query("INSERT INTO stock_issues(id,variant_id,reference,kind,detail) VALUES($1,$2,$3,'paid_stock_shortfall','Legacy shortfall')",[randomUUID(),variants[0],sale]);
  await c.query("INSERT INTO stock_issues(id,variant_id,reference,kind,detail,resolved_at) VALUES($1,$2,'old-resolved','count_shortfall','Resolved history',now())",[resolvedIssue,variants[2]]);
  await c.query(await readFile(resolve(apiRoot,'migrations/004_issue_identity.sql'),'utf8'));
  const issues=(await c.query('SELECT * FROM stock_issues')).rows;
  assert.equal(issues.filter(x=>x.reference===sale&&x.kind==='paid_stock_shortfall').length,2);
  assert.ok(issues.find(x=>x.id===resolvedIssue)?.resolved_at);
  assert.equal(issues.filter(x=>x.variant_id===variants[2]&&x.kind==='legacy_suspension_review'&&!x.resolved_at).length,1);
  assert.equal((await c.query('SELECT count(*)::int AS n FROM inventory_balances WHERE suspended')).rows[0].n,3);
 } finally {await c.query('ROLLBACK');c.release();await db.onModuleDestroy();}
});
