import test from 'node:test';
import assert from 'node:assert/strict';
import {TrendyolClient,TrendyolError,type TrendyolSettings,type CreateProductInput,type CreateReferenceData} from '../src/channels/index.js';
const references:CreateReferenceData={categories:[{id:11,name:'Synthetic',subCategories:[]}],brandIds:[5],attributesByCategory:{11:[]},valuesByAttribute:{}};
const product=(barcode:string,model='SYNTHETIC-MODEL'):CreateProductInput=>({barcode,stockCode:barcode,productMainId:model,title:'Sentetik ürün',description:'Yalnız yerel test',brandId:5,categoryId:11,origin:'TR',vatRate:10,salePrice:100,listPrice:100,images:[{url:'https://images.example.com/synthetic.jpg'}],attributes:[]});
const settings:TrendyolSettings={sellerId:'123',key:'synthetic-key',secret:'synthetic-secret',writesEnabled:true};
test('scoped client permits the whole selected set, rejects unrelated barcodes and never sends nonzero create stock',async()=>{
 const calls:Array<{url:URL;init:RequestInit}>=[],scope={operations:['createProducts','updateInventory'],barcodes:['ZI-A','ZI-B'],modelCodes:['SYNTHETIC-MODEL']};
 const client=new TrendyolClient({...settings,writeScope:scope},(async(url,init)=>{calls.push({url:new URL(String(url)),init:init!});return new Response(JSON.stringify({batchRequestId:'synthetic-batch'}));}) as typeof fetch);
 scope.barcodes.push('OLD-REAL-BARCODE');
 await client.createProducts([product('ZI-A'),product('ZI-B')],references);assert.equal(calls.length,1);assert.deepEqual(JSON.parse(String(calls[0].init.body)).items.map((v:{quantity:number})=>v.quantity),[0,0]);
 await assert.rejects(client.updateInventory([{barcode:'OLD-REAL-BARCODE',quantity:0}]),error=>error instanceof TrendyolError&&error.code==='WRITES_DISABLED');
 await assert.rejects(client.createProducts([product('ZI-A','OTHER-MODEL')],references));
 await assert.rejects(client.updatePrices([{barcode:'ZI-A',salePrice:100,listPrice:100}]));assert.equal(calls.length,1);
});
test('model-code filtering is URL encoded and constrained before network access',async()=>{
 const calls:URL[]=[];const client=new TrendyolClient({...settings,writesEnabled:false},(async url=>{calls.push(new URL(String(url)));return new Response(JSON.stringify({content:[],totalElements:0,totalPages:0}));}) as typeof fetch);
 await client.getApprovedProducts({productMainId:'MODEL & RED / 01',size:1});assert.equal(calls[0].searchParams.get('productMainId'),'MODEL & RED / 01');
 await assert.rejects(client.getUnapprovedProducts({productMainId:'x'.repeat(41)}));assert.equal(calls.length,1);
});
