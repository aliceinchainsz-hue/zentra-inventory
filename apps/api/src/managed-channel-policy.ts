import {readBoundCompany} from './company-boundary.js';
import {settings} from './config.js';
import {audit,type Tx} from './db.js';
import type {Actor} from './auth.js';
/** Operational cohort mode. Legacy capabilities remain available outside it;
 * no migration admits an old product or enables any transport permission. */
export const managedChannelMode=()=>process.env.INVENTORY_MANAGED_CHANNELS_MODE==='new-products';
export function managedCreateInput(raw:unknown){
 if(!managedChannelMode()||!raw||typeof raw!=='object'||Array.isArray(raw))return raw;
 const value=raw as Record<string,unknown>;if(!Array.isArray(value.variants))return raw;
 return {...value,variants:value.variants.map((entry,index)=>{if(!entry||typeof entry!=='object'||Array.isArray(entry))return entry;const v=entry as Record<string,unknown>;return{...v,sku:typeof v.sku==='string'&&v.sku.trim()?v.sku:`AUTO-${index}`,barcode:typeof v.barcode==='string'&&/^ZI-[0-9A-F]{32}$/.test(v.barcode)?v.barcode:'ZI-AUTO'};})};
}
export async function admitNewManagedProduct(c:Tx,productId:string,actor:Actor){
 if(!managedChannelMode())return;
 const company=await readBoundCompany(c,settings.companyId);
 await c.query('INSERT INTO managed_products(product_id,company_id,admitted_by) VALUES($1,$2,$3)',[productId,company.id,actor.id]);
 await audit(c,actor.id,'product.managed_origin',productId,{companyId:company.id,origin:'new_local_product',existingExternalProductImported:false});
}
export const managedCatalogFilter=(alias='p')=>managedChannelMode()?` AND EXISTS(SELECT 1 FROM managed_products managed_scope WHERE managed_scope.product_id=${alias}.id AND managed_scope.company_id=(SELECT id FROM public.inventory_company WHERE singleton=true))` : '';
