import test from 'node:test';
import assert from 'node:assert/strict';
import {externalDraft} from '../lib/external-drafts.ts';
import {externalDraftForm,completionRecovery,recoverCompletion} from '../lib/external-draft-recovery.ts';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
function source(){return externalDraft({id:id(2),companyId:id(1),state:'incomplete',version:1,reviewHash:'a'.repeat(64),readyForCatalogue:false,accepted:null,
  observation:{barcode:'SYNTHETIC-OPAQUE',modelCode:'MODEL',stockCode:'SKU',channelQuantity:null,salePriceCents:22000,listPriceCents:25000,customerPriceCents:null},
  catalogue:{modelCode:'MODEL',stockCode:'SKU',title:'Original',description:'',brand:'ZN',category:'Gömlek',color:'Beyaz',size:'M',origin:'TR',vatRate:10,salePriceCents:22000,listPriceCents:25000,images:[]},wholesalePriceCents:18000,costCents:12000,missing:['warehouseCount']},id(1));}
test('capture retains exact edited strings, excludes unknown fields, and keeps the source untouched',()=>{
  const old=source(),before=JSON.stringify(old),form={...externalDraftForm(old),cost:'139,50',description:'  Türkçe düzenleme\n',unrecognized:'excluded'};
  const r=completionRecovery(old,form);assert.deepEqual(r.edits,{description:'  Türkçe düzenleme\n',cost:'139,50'});assert.equal(r.freshVersion,null);assert.equal(r.sourceValues,null);assert.equal(JSON.stringify(old),before);
});
test('fresh source supplies untouched fields while only local edits are restored',()=>{
  const old=source(),r=completionRecovery(old,{...externalDraftForm(old),cost:'139,50',size:'XL'}),fresh={...old,version:2,costCents:12500,catalogue:{...old.catalogue,title:'Concurrent title',color:'Lacivert'}};
  const result=recoverCompletion(fresh,r);assert.equal(result.form.cost,'139,50');assert.equal(result.form.size,'XL');assert.equal(result.form.title,'Concurrent title');assert.equal(result.form.color,'Lacivert');assert.equal(result.recovery.sourceValues?.cost,'125,00');assert.equal(result.recovery.freshVersion,2);assert.deepEqual(result.recovery.unapplied,[]);
});
test('changed immutable identity remains fresh and the unapplied local value remains available',()=>{
  const old=source();old.observation.stockCode=null;old.catalogue.stockCode=null;
  const r=completionRecovery(old,{...externalDraftForm(old),stockCode:'LOCAL-SKU'}),fresh={...source(),version:2,observation:{...source().observation,stockCode:'REMOTE-SKU'},catalogue:{...source().catalogue,stockCode:'REMOTE-SKU'}};
  const result=recoverCompletion(fresh,r);assert.equal(result.form.stockCode,'REMOTE-SKU');assert.equal(result.recovery.edits.stockCode,'LOCAL-SKU');assert.deepEqual(result.recovery.unapplied,['stockCode']);
});
test('a now local record is never overwritten; all rejected edits remain visible for review',()=>{
  const old=source(),r=completionRecovery(old,{...externalDraftForm(old),cost:'139,50'}),result=recoverCompletion({...old,version:2,state:'already-local'},r);
  assert.equal(result.form.cost,'120,00');assert.equal(result.recovery.edits.cost,'139,50');assert.deepEqual(result.recovery.unapplied,['cost']);
});
test('foreign company, different draft and non-advancing version cannot supply recovery data',()=>{
  const old=source(),r=completionRecovery(old,{...externalDraftForm(old),cost:'139,50'});
  for(const wrong of [{version:1},{version:0},{version:2,id:id(9)},{version:2,companyId:id(9)}])assert.throws(()=>recoverCompletion({...old,...wrong},r));assert.equal(r.freshVersion,null);
});
