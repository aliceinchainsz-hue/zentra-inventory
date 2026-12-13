import test from 'node:test';
import assert from 'node:assert/strict';
import { identityOptions, identityProposal } from '../lib/variant-identity.ts';

test('variant identity requires unambiguous dimensions and the exact current product/model',()=>{
  assert.deepEqual(identityOptions([{key:' Renk ',value:'Beyaz'},{key:'BEDEN',value:'M'}]),{color:'Beyaz',size:'M'});
  for(const options of [[],[{key:'color',value:'Beyaz'}],[{key:'color',value:'Beyaz'},{key:'renk',value:'Siyah'},{key:'size',value:'M'}]])assert.throws(()=>identityOptions(options));
  const value={productId:'current',modelCode:'990338',policyVersion:1,barcodeKind:'internal-code128',sku:'990338-BYZ-M',barcode:'ZI-85EA854B017D4778B7DDD1373CED1B32'};
  assert.deepEqual(identityProposal(value,'current','990338'),{sku:value.sku,barcode:value.barcode});
  for(const changed of [{productId:'foreign'},{modelCode:'other'},{barcode:'1234567890123'},{sku:'OTHER-BYZ-M'},{policyVersion:2}])assert.throws(()=>identityProposal({...value,...changed},'current','990338'));
});
