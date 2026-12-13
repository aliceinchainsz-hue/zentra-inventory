import { NotFoundException } from '@nestjs/common';
import type { Db } from './db.js';
import { trendyolWirePrices } from './channel-prices.js';

// Pure local inspection: this module neither constructs a provider client nor reads credentials.
export async function inspectTrendyolOffline(db:Db,variantId:string){
 const row=(await db.query(`SELECT v.*,p.name,p.brand,p.category,p.model_code,p.images,b.balance,b.reserved,b.safety,b.allocated,b.suspended,l.mapping
 FROM variants v JOIN products p ON p.id=v.product_id JOIN inventory_balances b ON b.variant_id=v.id LEFT JOIN channel_listings l ON l.variant_id=v.id WHERE v.id=$1`,[variantId])).rows[0];
 if(!row)throw new NotFoundException('Varyant bulunamadı.');
 const mapping=row.mapping&&typeof row.mapping==='object'?row.mapping:{};
 const images:Array<unknown>=Array.isArray(row.images)?row.images:[];
 const publicImages=images.length>0&&images.every(value=>{try{const u=new URL(String(value));return u.protocol==='https:'&&!u.username&&!u.password;}catch{return false;}});
 const checks={
  'SKU ve barkod':typeof row.sku==='string'&&row.sku.length>0&&typeof row.barcode==='string'&&/^[\p{L}\p{N}._-]+$/u.test(row.barcode),
  'Platform fiyatları':Number.isInteger(row.trendyol_price_cents)&&row.trendyol_price_cents>0&&row.trendyol_list_price_cents>=row.trendyol_price_cents,
  'KDV ve menşei':[0,1,10,20].includes(row.vat_rate)&&/^[A-Z]{2}$/.test(row.origin),
  'Ortak stok tutarlılığı':!row.suspended&&row.balance-row.reserved-row.allocated-row.safety>=0,
  'Kanal kategori ve marka eşlemesi':Number.isInteger(mapping.categoryId)&&mapping.categoryId>0&&Number.isInteger(mapping.brandId)&&mapping.brandId>0,
  'Canlı kanal için açık HTTPS görselleri':publicImages,
 };
 return {variantId,providerContacted:false as const,publishAllowed:false as const,checks,preview:{barcode:row.barcode,stockCode:row.sku,...trendyolWirePrices(row),quantity:0},sharedStock:{balance:row.balance,webAvailable:row.suspended?0:Math.max(0,row.balance-row.reserved-row.allocated-row.safety),trendyolAllocated:row.allocated}};
}
