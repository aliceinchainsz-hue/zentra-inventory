import test from 'node:test';
import assert from 'node:assert/strict';
import {publicSiteBase,readStoreContactConfiguration,storeContactPolicy} from '../src/store-contact-policy.js';
test('WhatsApp inquiry stays independent of stock, checkout and closed preview',()=>{
 const c=readStoreContactConfiguration({ZENTRA_CONTACT_MODE:'whatsapp',ZENTRA_WHATSAPP_NUMBER:'+900000000000'});
 assert.deepEqual(storeContactPolicy(c,{closedPreview:true,production:false}),{contactMode:'whatsapp',contactEnabled:true,onlinePaymentEnabled:false,whatsapp:{number:'900000000000'}});
 assert.equal(storeContactPolicy(c,{closedPreview:false,production:true}).onlinePaymentEnabled,false);
});
test('missing configuration never invents an active public site or shop number',()=>{
 assert.deepEqual(readStoreContactConfiguration({}),{mode:'disabled'});
 assert.deepEqual(storeContactPolicy({mode:'disabled'},{closedPreview:false,production:false}),{contactMode:'disabled',contactEnabled:false,onlinePaymentEnabled:false});
 assert.throws(()=>readStoreContactConfiguration({ZENTRA_CONTACT_MODE:'whatsapp'}));
 for(const number of ['','0000','https://wa.me/900000000000','90000 0000000','900000000000?text=x'])assert.throws(()=>readStoreContactConfiguration({ZENTRA_CONTACT_MODE:'whatsapp',ZENTRA_WHATSAPP_NUMBER:number}));
});
test('public canonical base rejects private, misleading and credential-bearing addresses',()=>{
 for(const value of ['http://example.invalid','https://localhost','https://localhost.localhost','https://127.0.0.1','https://2130706433','https://10.1.1.1','https://172.16.1.1','https://192.168.1.1','https://[::1]','https://a.local','https://user:secret@example.invalid','https://example.invalid/path','https://example.invalid/?token=x'])assert.throws(()=>publicSiteBase(value));
 assert.equal(publicSiteBase(undefined),undefined);assert.equal(publicSiteBase('https://shop.example.invalid/'),'https://shop.example.invalid');
});
test('legacy checkout requires explicit nonproduction nonclosed test mode',()=>{
 assert.equal(storeContactPolicy({mode:'test-checkout'},{closedPreview:false,production:false}).onlinePaymentEnabled,true);
 assert.equal(storeContactPolicy({mode:'test-checkout'},{closedPreview:true,production:false}).onlinePaymentEnabled,false);
 assert.equal(storeContactPolicy({mode:'test-checkout'},{closedPreview:false,production:true}).onlinePaymentEnabled,false);
});
