import {checkDraftBrand} from './trendyol-product-fields.js';
import {Injectable,Inject,NotFoundException,ConflictException,BadRequestException,ForbiddenException} from '@nestjs/common';
import {z} from 'zod';
import {Db,audit,enqueue,canonicalUuid} from './db.js';
import {requireCapability} from './permissions.js';
import {SyncService} from './sync.js';
import type {Actor} from './auth.js';
import {validateCreateProducts} from './channels/index.js';
const attribute=z.object({attributeId:z.number().int().positive(),attributeValueId:z.number().int().positive().optional(),attributeValueIds:z.array(z.number().int().positive()).min(1).max(100).optional(),customAttributeValue:z.string().trim().min(1).max(500).optional()}).strict();
const mappingSchema=z.object({categoryId:z.number().int().positive(),brandId:z.number().int().positive(),attributes:z.array(attribute).max(100),dimensionalWeight:z.number().min(0).max(10000).optional()}).strict();
@Injectable()
export class MappingService{
 constructor(@Inject(Db)private db:Db,@Inject(SyncService)private sync:SyncService){}
 async get(id:string){const r=(await this.db.query('SELECT l.*,v.version FROM channel_listings l JOIN variants v ON v.id=l.variant_id WHERE v.id=$1',[id])).rows[0];if(!r)throw new NotFoundException('Varyant bulunamadı.');return {mapping:r.mapping,externalIds:r.external_ids,observedState:r.observed_state,version:r.version};}
 async save(id:string,raw:unknown,actor:Actor){
  const i=z.object({mapping:mappingSchema,version:z.number().int().positive()}).strict().parse(raw);
  const refs=await this.sync.references([i.mapping]);if(!refs)throw new ConflictException('Güncel Trendyol sözlükleri yüklenmeden eşleştirme kaydedilemez. Bağlantıyı ve sözlükleri kontrol edin.');
  await this.db.tx(async c=>{
   // Reference loading can outlive the request's initial authorization. Retain
   // the current admin row until commit, matching account-revocation locking.
   const current=(await c.query('SELECT role,active FROM users WHERE id=$1 FOR SHARE',[canonicalUuid(actor.id)])).rows[0];
   if(!current?.active||current.role!=='admin')throw new ForbiddenException('Eşleme için güncel, aktif yönetici yetkisi gerekli.');
   const relation=(await c.query('SELECT product_id FROM variants WHERE id=$1',[id])).rows[0];if(!relation)throw new NotFoundException('Varyant bulunamadı.');
   const p=(await c.query('SELECT * FROM products WHERE id=$1 FOR UPDATE',[relation.product_id])).rows[0];
   // Mapping administration is independent of publication. The existing
   // automatic publication path additionally requires its own current scope.
   if(p.trendyol_desired)await requireCapability(c,actor,'channel.publish',{lock:true});
   const v=(await c.query('SELECT * FROM variants WHERE id=$1 FOR UPDATE',[id])).rows[0];if(v.version!==i.version)throw new ConflictException('Varyant başka işlemde değişti; yenileyin.');
   checkDraftBrand(p.brand,[i.mapping.brandId],refs);
   const issues=validateCreateProducts([{barcode:v.barcode,productMainId:p.model_code,stockCode:v.sku,title:p.name,description:p.description,brandId:i.mapping.brandId,categoryId:i.mapping.categoryId,origin:v.origin,vatRate:v.vat_rate,listPrice:v.list_price_cents/100,salePrice:v.price_cents/100,images:p.images.map((url:string)=>({url})),attributes:i.mapping.attributes,dimensionalWeight:i.mapping.dimensionalWeight}],refs).filter(x=>/brandId|categoryId|attributes/.test(x.field));
   if(issues.length)throw new BadRequestException(issues.map(x=>x.message).join(' · '));
   await c.query('UPDATE channel_listings SET mapping=$2 WHERE variant_id=$1',[id,JSON.stringify(i.mapping)]);
   await c.query('UPDATE variants SET version=version+1 WHERE id=$1',[id]);
   await c.query('UPDATE products SET version=version+1,updated_at=now() WHERE id=$1',[p.id]);
   await audit(c,actor.id,'trendyol.mapping',id,i.mapping);if(p.trendyol_desired)await enqueue(c,'publish',p.id,null,p.version+1);
  });return this.get(id);
 }
}
