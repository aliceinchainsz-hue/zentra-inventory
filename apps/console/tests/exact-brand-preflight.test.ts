import assert from 'node:assert/strict';
import test from 'node:test';
import {selectableBrandPages} from '../lib/taxonomy.ts';
import {readProductChannelTaxonomy,buildProductChannelMappings} from '../lib/product-channel-fields.ts';
import {channelEntries,channelVariants,filledChannelDraft} from './product-channel-fixture.ts';
test('only the exact verified ID is selectable without loading the full global brand catalog',()=>{
 let entries=channelEntries().filter(e=>!e.key.startsWith('brands'));
 const hit={key:'brand-name:RESM%C3%8E',payload:{brands:[{id:200,name:'RESMÎ'}]},refreshedAt:new Date().toISOString()};
 entries=readProductChannelTaxonomy({items:[...entries,hit]});assert.deepEqual(selectableBrandPages(entries).exactIds,[200]);assert.equal(selectableBrandPages(entries).nextPage,0);
 assert.ok(buildProductChannelMappings(filledChannelDraft(),entries,channelVariants));assert.throws(()=>buildProductChannelMappings({...filledChannelDraft(),brandId:201},entries,channelVariants));
 assert.throws(()=>buildProductChannelMappings(filledChannelDraft(),entries.map(e=>e===entries.at(-1)?{...e,key:'brand-name:WRONG'}:e),channelVariants));
});


test('raw paged conflicts cannot be overwritten by later duplicate IDs or exact hits',()=>{const refreshedAt=new Date().toISOString(),entry=(key:string,name:string,size:number)=>({key,payload:{brands:[{id:2,name}],size},refreshedAt});const result=selectableBrandPages([entry('brands:0','OLD',1),entry('brands:1','NEW',2),entry('brand-name:NEW','NEW',1)]);assert.deepEqual(result.choices,[]);assert.deepEqual(result.exactIds,[]);});
