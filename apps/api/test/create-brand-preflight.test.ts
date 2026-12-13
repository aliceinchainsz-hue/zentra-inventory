import {assertEmptyCreateLookup,assertCreateIdentitiesAbsent} from '../src/channels/create-absence.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {TrendyolClient} from '../src/channels/trendyol.client.js';
import {exactBrandResponse,selectedBrand,confirmCurrentBrand,configureBrandAliases,parseBrandAliases} from '../src/channels/brand-identity.js';
import {readFreshTaxonomyReferences,checkDraftBrand} from '../src/trendyol-product-fields.js';
import {validateCreateProducts} from '../src/channels/validation.js';
import {AmbiguousWriteError} from '../src/channels/types.js';
const verified={id:900001,name:'SYNTHBRAND'}, prefix='trendyol:stage:123:';
configureBrandAliases([{localName:'Synthetic Brand',officialId:900001,officialName:'SYNTHBRAND'}]);
test('brand aliases are configuration-only and strictly validated',()=>{
 assert.deepEqual(parseBrandAliases(undefined),[]);assert.deepEqual(parseBrandAliases(''),[]);
 assert.deepEqual(parseBrandAliases('[{"localName":"Local","officialId":7,"officialName":"OFFICIAL"}]'),[{localName:'Local',officialId:7,officialName:'OFFICIAL'}]);
 for(const bad of ['{','{}','[{"localName":"","officialId":7,"officialName":"X"}]','[{"localName":"A","officialId":0,"officialName":"X"}]','[{"localName":"A","officialId":"7","officialName":"X"}]'])assert.throws(()=>parseBrandAliases(bad));
 configureBrandAliases([]);
 try{assert.throws(()=>selectedBrand('Synthetic Brand',[900001],[{id:900001,name:'SYNTHBRAND'}]));}
 finally{configureBrandAliases([{localName:'Synthetic Brand',officialId:900001,officialName:'SYNTHBRAND'}]);}
 assert.deepEqual(selectedBrand('Synthetic Brand',[900001],[{id:900001,name:'SYNTHBRAND'}]),{id:900001,name:'SYNTHBRAND'});
});
const f={sellerId:'123',key:'fixture',secret:'fixture',writesEnabled:true};
const product={barcode:'SYNTH-ONLY-1',productMainId:'SYNTH-MODEL',stockCode:'FIX-1',title:'Test',description:'Synthetic',brandId:verified.id,categoryId:604,origin:'TR',listPrice:99.9,salePrice:99.9,vatRate:10,images:[{url:'https://images.example.com/photo.jpg'}],attributes:[{attributeId:1,attributeValueId:3960}]};
const cat={id:604,name:'fixture',subCategories:[]}, attr={attribute:{id:1,name:'Size'},allowCustom:false,allowMultipleAttributeValues:false,required:true};
const refs={categories:[cat],brands:[verified],brandIds:[verified.id],attributesByCategory:{604:[attr]},valuesByAttribute:{'604:1':[3960]}};
test('unique provider name is case-sensitive and scoped to the precise fixed GET',async()=>{
 const calls:{url:URL;method?:string}[]=[];const wanted='Şirket & Ürün/A';
 const transport:typeof fetch=async(url,init)=>{calls.push({url:new URL(String(url)),method:init?.method});return Response.json([{id:91,name:'similar'},{id:90,name:wanted}]);};
 const b=await new TrendyolClient(f,transport).getBrandByName(wanted);assert.deepEqual(b,{id:90,name:wanted});assert.equal(calls.length,1);assert.equal(calls[0].method,'GET');assert.equal(calls[0].url.origin,'https://stageapigw.trendyol.com');assert.equal(calls[0].url.pathname,'/integration/product/brands/by-name');assert.deepEqual([...calls[0].url.searchParams],[['name',wanted]]);
});
for(const [label,response] of Object.entries({empty:[],fuzzy:[{id:1,name:'synthbrand'}],duplicate:[verified,{id:2,name:'SYNTHBRAND'}],repeated:[verified,verified],contradictory:[verified,{id:verified.id,name:'OTHER'}],badId:[{id:'900001',name:'SYNTHBRAND'}],badShape:{brands:[verified]}})){
 test('reject ambiguous or untrustworthy provider response: '+label,()=>assert.throws(()=>exactBrandResponse(response,'SYNTHBRAND')));
}
test('selected ID must match local identity; unrelated names are not simplified to aliases',()=>{
 assert.deepEqual(selectedBrand('Synthetic Brand',[verified.id,verified.id],[verified]),verified);
 assert.deepEqual(selectedBrand(verified.name,[verified.id],[verified]),verified);
 for(const args of [
 ['Synthetic Brand',[2],[{id:2,name:'SYNTHBRAND'}]],['Synthetic Brand',[verified.id],[{id:verified.id,name:'OTHER'}]],['Synthetic Brand',[verified.id],[]],
 ['Synthetic Brand',[verified.id,2],[verified]],['AB',[2],[{id:2,name:'A B'}]],['Synthetic Brand',[verified.id],[verified,{id:3,name:'Synthetic Brand'}]],
 ['SYNTHBRAND',[verified.id],[verified,{id:3,name:'SYNTHBRAND'}]],['SYNTHBRAND',[verified.id],[verified,{id:verified.id,name:'OTHER'}]],
 ] as const) assert.throws(()=>selectedBrand(...args as [string,readonly unknown[],readonly {id:number;name:string}[]]));
});
test('read fresh scoped reference for exact name cache, no full brand catalog required; later-page enum is usable only when present',async()=>{
 const rows=[['categories',{categories:[cat]}],['brand-name:SYNTHBRAND',{brands:[verified]}],['attributes:604',{id:604,categoryAttributes:[attr]}],['values:604:1:0',{content:[{attributeValueId:123}]}],['values:604:1:2',{content:[{attributeValueId:3960}]}]];
 const read=async()=>readFreshTaxonomyReferences({async query(sql,args){assert.match(sql,/refreshed_at>now\(\)-interval '7 days'/);assert.deepEqual(args,[prefix+'%']);return{rows:rows.map(([key,payload])=>({cache_key:prefix+key,payload}))};}},prefix,[{categoryId:604}]);
 const got=await read();assert.ok(got);assert.deepEqual(selectedBrand('Synthetic Brand',[verified.id],got.brands),verified);assert.deepEqual(validateCreateProducts([product],got),[]);
 rows.pop();const missing=await read();assert.ok(missing);assert.ok(validateCreateProducts([product],missing).some(i=>i.code==='UNKNOWN_ATTRIBUTE_VALUE'));
 rows[1][0]='brand-name:OTHER';assert.equal(await read(),null);
});
test('no write before exact identity, category/enum mapping and duplicate preflight; ambiguous response is not retried by the client',async()=>{
 let writes=0,mode='wrong-id';const client=new TrendyolClient(f,async(url,init)=>{if(init?.method==='GET'){assert.match(String(url),/\/brands\/by-name\?name=SYNTHBRAND$/);return Response.json([{...verified,id:mode==='wrong-id'?2:verified.id}]);}writes++;assert.equal(new URL(String(url)).pathname,'/integration/product/sellers/123/v2/products');const wire=JSON.parse(String(init?.body));assert.equal(wire.items.length,1);assert.equal(wire.items[0].quantity,0);assert.equal(wire.items[0].brandId,verified.id);assert.equal(wire.items[0].barcode,product.barcode);assert.equal('brands' in wire.items[0],false);return Response.json(mode==='ambiguous'?{}:{batchRequestId:'batch-1'});});
 const submit=async(items:typeof product[])=>{const brand=selectedBrand('Synthetic Brand',items.map(i=>i.brandId),refs.brands);await confirmCurrentBrand(client,brand);return client.createProducts(items,refs);};
 await assert.rejects(submit([product]));assert.equal(writes,0);mode='ok';
 for(const bad of [[product,{...product}],[{...product,attributes:[]}],[{...product,attributes:[{attributeId:1,attributeValueId:99}]}],[{...product,images:[{url:'http://localhost/a'}]}],[{...product,barcode:'A B'},{...product,barcode:'AB'}]])await assert.rejects(submit(bad));
 assert.equal(writes,0);mode='ambiguous';await assert.rejects(submit([product]),AmbiguousWriteError);assert.equal(writes,1);
});
test('incorrect category identity or ill-typed required flag cannot be loaded into cache',async()=>{
 for (const raw of [{id:605,categoryAttributes:[]},{id:604,categoryAttributes:[{...attr,categoryId:605}]},{id:604,categoryAttributes:[{...attr,categoryId:604,required:'false'}]}]){
  const client=new TrendyolClient(f,async()=>Response.json(raw));await assert.rejects(client.getAttributes(604));
 }
});


test('inconsistent empty result never proves barcode/model absence',()=>{assert.doesNotThrow(()=>assertEmptyCreateLookup({content:[],totalElements:0,totalPages:0,page:0})); for(const raw of [{content:[]},{content:[],totalElements:0,totalPages:3},{content:[],totalElements:0,nextPageToken:'more'},{content:[],totalElements:0,page:1},{content:[{}],totalElements:0},{content:[],totalElements:1}])assert.throws(()=>assertEmptyCreateLookup(raw));});

test('a pending entry prevents POST even if absent from approved catalog; short-circuit after first contradiction',async()=>{const lists:string[]=[];const empty={content:[],totalElements:0};const c={async getApprovedProducts(){lists.push('approved');return empty},async getUnapprovedProducts(){lists.push('unapproved');return{totalElements:1,content:[{barcode:'other'}]}}};await assert.rejects(assertCreateIdentitiesAbsent(c,'MODEL',['FIX-1']));assert.deepEqual(lists,['approved','unapproved']);});

test('operator receives an actionable 400 for a conflicting saved mapping rather than a generic server failure',()=>{assert.throws(()=>checkDraftBrand('DIFFERENT',[verified.id],refs),(e:unknown)=>e instanceof Error && (e as {getStatus?:()=>number}).getStatus?.()===400 && /marka/i.test(e.message));});
