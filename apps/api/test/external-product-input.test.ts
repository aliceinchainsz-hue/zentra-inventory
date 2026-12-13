import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedDrafts } from '../src/external-product-input.js';
import { approvedPage, categoryRules } from './fixtures/approved-page.js';

test('V2 draft preserves opaque identifiers, separates all prices and treats missing stock as unknown',()=>{
  const input=approvedPage(), drafts=approvedDrafts(input,'123',categoryRules);
  assert.equal(drafts.length,2);
  assert.equal(drafts[0]!.modelCode,'990338');assert.equal(drafts[0]!.stockCode,'MiXeD-SKU');assert.equal(drafts[0]!.barcode,'000Opaque-AbC');
  assert.equal(drafts[0]!.color,'Beyaz');assert.equal(drafts[0]!.size,'M');assert.equal(drafts[1]!.size,'L');
  assert.equal(drafts[0]!.channelQuantity,0);assert.equal(drafts[1]!.channelQuantity,null);
  assert.deepEqual([drafts[0]!.salePriceCents,drafts[0]!.listPriceCents,drafts[0]!.customerPriceCents],[22000,25000,19900]);
  assert.doesNotMatch(JSON.stringify(drafts),/private-operator|lastModifiedBy|apiSecret|wholesale|warehouse/);
  assert.equal(approvedDrafts(input,'123')[0]!.color,null);assert.equal(approvedDrafts(input,'123')[0]!.size,null);
  input.content[0]!.attributes.push({attributeId:47,attributeValue:'Siyah'});
  assert.equal(approvedDrafts(input,'123',categoryRules)[0]!.color,null);
});

test('V2 draft rejects foreign supplier, guessed conflicting roles, invalid money and unsafe numeric IDs',()=>{
  assert.throws(()=>approvedDrafts(approvedPage(),'456',categoryRules),/EXTERNAL_SELLER_MISMATCH/);
  assert.throws(()=>approvedDrafts(approvedPage(),'123',[{categoryId:12,colorAttributeId:47,sizeAttributeId:47}]));
  for(const [field,value] of [['contentId',Number.MAX_SAFE_INTEGER+1],['contentId',0]]) {
    const input=approvedPage();Object.assign(input.content[0]!,{[field as string]:value});assert.throws(()=>approvedDrafts(input,'123'));
  }
  const input=approvedPage();input.content[0]!.variants[0]!.price.salePrice=10.001;assert.throws(()=>approvedDrafts(input,'123'));
});
