import {hash,type Tx} from './db.js';
import {enqueueWebsitePublication} from './website-publication.js';
import {managedCatalogFilter} from './managed-channel-policy.js';

/** The business transaction records an intent only. No HTTP, key access or
 * public-success claim is possible here, including when hosting is absent. */
export async function queueWebsiteProductChange(c:Tx,ids:string[],actorId:string|null,operation:string,{force=false,includeTrendyolMedia=false}: {force?:boolean;includeTrendyolMedia?:boolean}={}){
 const selected=[...new Set(ids)].sort();if(!selected.length)return null;
 const products=(await c.query(`SELECT p.id FROM products p WHERE p.id=ANY($1::uuid[]) AND ($2 OR p.website_published OR ($3 AND p.trendyol_desired)) ${managedCatalogFilter()} ORDER BY p.id`,[selected,force,includeTrendyolMedia])).rows;
 if(!products.length)return null;
 return enqueueWebsitePublication(c,{operationId:'web:'+hash(operation),causeProductIds:products.map(product=>product.id),authorizerId:actorId});
}
