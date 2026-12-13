import test from 'node:test';
import assert from 'node:assert/strict';
import {ApprovedV2Adapter,readPageInput} from '../src/external-v2-adapter.js';
import {ZENTRA_COMPANY_ID} from '../src/company-boundary.js';
const identity={companyId:ZENTRA_COMPANY_ID,sellerId:'123',environment:'stage' as const};
test('V2 read transport is mandatory, fixed to bound approved GET and supports opaque continuation without credentials',async()=>{
  let called=0;const adapter=new ApprovedV2Adapter(identity,[],(async(input,init)=>{
    called++;const url=new URL(String(input));assert.equal(url.hostname,'stageapigw.trendyol.com');assert.equal(url.pathname,'/integration/product/sellers/123/products/approved');
    assert.equal(url.searchParams.get('nextPageToken'),'opaque/+?');assert.equal(url.searchParams.has('page'),false);assert.equal(init?.method,'GET');assert.equal(init?.redirect,'error');assert.equal(new Headers(init?.headers).has('Authorization'),false);
    return Response.json({content:[]});
  }) as typeof fetch);
  await adapter.read(readPageInput.parse({nextPageToken:'opaque/+?'}),new AbortController().signal);assert.equal(called,1);
  for(const query of [{size:101},{page:101,size:100},{sellerId:'456'},{url:'https://other.invalid'},{page:-1}])assert.throws(()=>readPageInput.parse(query));
  assert.throws(()=>new ApprovedV2Adapter({...identity,sellerId:'123/../456'},[],(()=>{}) as typeof fetch));
});
test('aborted or provider-rejected read cannot return an accepted page',async()=>{
  const aborted=new AbortController();aborted.abort();let calls=0;
  const adapter=new ApprovedV2Adapter(identity,[],(async()=>{calls++;return Response.json({content:[]});}) as typeof fetch);
  await assert.rejects(adapter.read(readPageInput.parse({}),aborted.signal));assert.equal(calls,0);
  const rejected=new ApprovedV2Adapter(identity,[],(async()=>new Response(null,{status:403})) as typeof fetch);
  await assert.rejects(rejected.read(readPageInput.parse({}),new AbortController().signal),/EXTERNAL_READ_REJECTED/);
});
