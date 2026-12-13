import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultDetails, calendarDate, metadataInput, stockOperationInput, pieces, profitEstimate, parseCsv, csvDocument, importMoney, IMPORT_COLUMNS, inspectionInput } from '../src/inventory-operations-input.js';

test('package/carton conversion is exact, zero stocktake is supported and integer overflow is refused',()=>{
 const details={unitsPerPackage:6,packagesPerCarton:4};assert.equal(pieces(3,'piece',details),3);assert.equal(pieces(3,'package',details),18);assert.equal(pieces(3,'carton',details),72);assert.equal(pieces(0,'carton',details),0);
 assert.throws(()=>pieces(1000000,'carton',{unitsPerPackage:1000000,packagesPerCarton:1000000}));
 const line={variantId:'f28a91ef-3507-4f46-ab76-8b08a7215794',quantity:0,unit:'piece',inventoryVersion:1,variantVersion:1,metadataVersion:0};assert.equal(stockOperationInput.safeParse({kind:'stocktake',reason:'Raf sayımı',lines:[line]}).success,true);assert.equal(stockOperationInput.safeParse({kind:'loss',reason:'Raf sayımı',lines:[line]}).success,false);
 assert.equal(stockOperationInput.safeParse({kind:'stocktake',reason:'Raf sayımı',lines:[line,{...line,variantId:line.variantId.toUpperCase()}]}).success,false);
});
test('unknown costs remain unknown; explicit zero costs and channel commission yield only labelled estimates',()=>{
 assert.equal(profitEstimate(10000,defaultDetails,'website').state,'incomplete');
 const details={...defaultDetails,unitCostCents:2000,webCommissionBps:0,trendyolCommissionBps:1500,discountCents:500,shippingCents:1000};
 assert.equal(profitEstimate(10000,details,'website').estimateCents,6500);assert.equal(profitEstimate(10000,details,'trendyol').estimateCents,5000);assert.equal(profitEstimate(10000,details,'trendyol').excludesTaxAndOtherExpenses,true);
 assert.equal(profitEstimate(10000,{...details,shippingCents:null},'website').state,'incomplete');
});
test('metadata dates, ranges and return inspection consent reject invalid or invented values',()=>{
 assert.equal(calendarDate.safeParse('2024-02-29').success,true);assert.equal(calendarDate.safeParse('2026-02-29').success,false);assert.equal(calendarDate.safeParse('0000-01-01').success,false);
 assert.equal(metadataInput.safeParse({...defaultDetails,version:0,reason:'Raf bilgisi'}).success,true);assert.equal(metadataInput.safeParse({...defaultDetails,version:0,reason:'Raf bilgisi',unitsPerPackage:0}).success,false);
 assert.equal(metadataInput.safeParse({...defaultDetails,version:0,reason:'Koli kapasite kontrolü',unitsPerPackage:1000000,packagesPerCarton:1000000}).success,false);
 assert.equal(inspectionInput.safeParse({saleId:'f28a91ef-3507-4f46-ab76-8b08a7215794',variantId:'c0913663-aabd-4f4b-8801-eaf59cfd359e',quantity:1,disposition:'restock',inspected:false,physicalReceived:true,reason:'Fiziksel iade kontrolü'}).success,false);
});
test('CSV accepts quoted delimiters/newlines, UTF8 BOM, escaped quotes and exact leading zero barcodes',()=>{
 const csv=csvDocument(IMPORT_COLUMNS,[['M001','Elbise, "özel"\nyeni','ZN','Elbise','S001','000001','Mavi','M','12.50','','','','0','20','TR','','']]);const parsed=parseCsv(csv);
 assert.deepEqual(parsed.errors,[]);assert.equal(parsed.rows[0].barcode,'000001');assert.equal(parsed.rows[0].name,'Elbise, "özel"\nyeni');assert.equal(importMoney(parsed.rows[0].webPrice),1250);
 assert.equal(importMoney('12,50'),1250);assert.equal(importMoney('',false),undefined);assert.throws(()=>importMoney('1e3'));assert.throws(()=>importMoney('0'));assert.throws(()=>importMoney('12.123'));
});
test('malformed, huge, duplicate-header and missing-header CSV is explicitly rejected',()=>{
 for(const csv of ['modelCode,name\nM1,"unclosed','modelCode,modelCode\nA,A','sku,barcode\nA,B','\0bad','x'.repeat(2*1024*1024+1)])assert.ok(parseCsv(csv).errors.length>0);
 const lines=['modelCode,name,brand,category,sku,barcode,webPrice,stock',...Array.from({length:501},(_,i)=>`M${i},Test,ZN,Elbise,S${i},B${i},1,0`)];assert.ok(parseCsv(lines.join('\n')).errors.some(e=>e.message.includes('500')));
 assert.ok(parseCsv(csvDocument(Array.from({length:65},(_,i)=>'h'+i),[Array(65).fill('value')])).errors.some(e=>e.message.includes('64')));
 assert.ok(parseCsv(csvDocument(IMPORT_COLUMNS,[['M1','Test','ZN','Elbise','S1','B1','Mavi','M','100.00','','','','0','20','TR','x'.repeat(32769),'']])).errors.some(e=>e.message.includes('32.768')));
});
test('export escapes spreadsheet formulas without evaluating content or breaking RFC4180 cells',()=>{
 const result=csvDocument(['name','barcode'],[['=HYPERLINK("https://example.invalid")','+123'],['normal','000001'],[' @SUM(1,2)','-42']]);assert.ok(result.includes('"\'=HYPERLINK(""https://example.invalid"")"'));assert.ok(result.includes('"\'+123"'));assert.ok(result.includes('"000001"'));assert.ok(result.includes('"\' @SUM(1,2)"'));
});
