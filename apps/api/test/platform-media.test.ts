import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,readdir,realpath,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { imageKind,ManagedImagesService } from '../src/managed-images.js';
import { readCompanyImage } from '../src/company-files.js';
import { trendyolWirePrices } from '../src/channel-prices.js';
import { platformPriceInput } from '../src/platform-prices.js';
import { settings } from '../src/config.js';
import type { Db } from '../src/db.js';
const fixture=await readFile(new URL('./fixtures/synthetic-colors.png',import.meta.url));
test('managed image validation accepts real PNG, rejects corrupt CRC, wrong type, script and truncated payload',()=>{
 assert.equal(imageKind(fixture,'image/png'),'png');
 const corrupt=Buffer.from(fixture);corrupt[corrupt.length-5]^=1;
 for(const [data,type] of [[corrupt,'image/png'],[fixture,'image/jpeg'],[Buffer.from('<svg onload="alert(1)"></svg>'),'image/png'],[fixture.subarray(0,fixture.length-1),'image/png']] as const)assert.throws(()=>imageKind(data,type));
});
test('identical concurrent uploads deduplicate atomically and reopened file bytes match the content hash',async()=>{
 // Canonical path: Windows runners expose TEMP as an 8.3 short path (RUNNER~1) that the realpath check rejects.
 const base=await realpath(tmpdir()),root=await realpath(await mkdtemp(join(base,'zn-managed-image-test-'))),old=settings.companyFilesRoot;
 settings.companyFilesRoot=root;
 const companyId='a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd';
 try{
  const service=new ManagedImagesService({companyProfile:async()=>({id:companyId})}as unknown as Db);
  const [a,b]=await Promise.all([service.save(fixture,'image/png'),service.save(fixture,'image/png')]);assert.deepEqual(a,b);
  const dir=join(root,companyId,'images'),name=a.url.split('/').at(-1)!;
  assert.deepEqual(await readdir(dir),[name]);
  const reopened=await readCompanyImage(dir,name);assert.deepEqual(reopened.bytes,fixture);assert.equal(createHash('sha256').update(reopened.bytes).digest('hex'),a.sha256);
  await assert.rejects(()=>readCompanyImage(dir,'../outside.png'));
 }finally{settings.companyFilesRoot=old;assert.ok(resolve(root).startsWith(base+'\\')||resolve(root).startsWith(base+'/'));assert.match(root,/zn-managed-image-test-/);await rm(root,{recursive:true});}
});
test('Trendyol price payload uses channel price while legacy row fallback remains compatible',()=>{
 assert.deepEqual(trendyolWirePrices({price_cents:10000,list_price_cents:12000,trendyol_price_cents:15000,trendyol_list_price_cents:18000}),{salePrice:150,listPrice:180});
 assert.deepEqual(trendyolWirePrices({price_cents:10000,list_price_cents:12000}),{salePrice:100,listPrice:120});
 assert.throws(()=>trendyolWirePrices({price_cents:10000,list_price_cents:9000}));
});
test('platform price input rejects stock edits, fractional cents and inverted channel prices',()=>{
 const valid={websitePriceCents:10000,websiteListPriceCents:12000,trendyolPriceCents:15000,trendyolListPriceCents:18000,version:1};
 assert.equal(platformPriceInput.safeParse(valid).success,true);
 for(const invalid of [{...valid,balance:99},{...valid,trendyolPriceCents:15000.1},{...valid,trendyolListPriceCents:14999},{...valid,version:0}])assert.equal(platformPriceInput.safeParse(invalid).success,false);
});
