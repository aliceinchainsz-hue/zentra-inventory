import test from 'node:test';import assert from 'node:assert/strict';import {proposeVariantIdentity} from '../src/variant-identity.js';
const nonce='85ea854b-017d-4778-b7dd-d1373ced1b32';
test('model stays opaque; color/size codes differ; internal barcode is not an invented GTIN',()=>{
 const white=proposeVariantIdentity('990338','Beyaz','M',nonce),black=proposeVariantIdentity('990338','Siyah','M',nonce),large=proposeVariantIdentity('990338','Beyaz','L',nonce);
 assert.equal(white.modelCode,'990338');assert.equal(white.sku,'990338-BYZ-M');assert.notEqual(white.sku,black.sku);assert.notEqual(white.sku,large.sku);
 assert.equal(white.barcode,'ZI-85EA854B017D4778B7DDD1373CED1B32');assert.equal(white.barcodeKind,'internal-code128');assert.ok(white.barcode.length<=40);assert.doesNotMatch(white.barcode,/^\d{13}$/);
 assert.equal(proposeVariantIdentity(' Mixed Model ','constructor','Tek Beden',nonce).modelCode,' Mixed Model ');
 assert.match(proposeVariantIdentity('X','constructor','M',nonce).colorCode,/^C[A-F0-9]{8}$/);
 assert.equal(proposeVariantIdentity('X',' KIRMIZI ','M',nonce).colorCode,'KRM');
 assert.notEqual(proposeVariantIdentity('X','Beyaz','M').barcode,proposeVariantIdentity('X','Beyaz','M').barcode);
});
