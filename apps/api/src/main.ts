import 'reflect-metadata';
import { Module, Controller, Get, Post, Patch, Body, Param, Query, Req, Res, Inject, Catch, HttpException, type ExceptionFilter, type ArgumentsHost, Optional, type DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import express, { type Request, type Response, type NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { resolve } from 'node:path';
import { z, ZodError } from 'zod';
import { Db, enqueue, audit, canonicalUuid } from './db.js';
import { settings, apiRoot, checkConfiguration } from './config.js';
import { AuthService } from './auth.js';
import { CatalogService } from './catalog.js';
import { ExternalProductsService } from './external-products.js';
import { ExternalProductsController } from './external-products-controller.js';
import { ExternalReadService, APPROVED_READ_PORT } from './external-read-service.js';
import type { ApprovedReadPort } from './external-v2-adapter.js';
import { CredentialEntryController } from './credential-entry-controller.js';
import { CredentialEntryService, CREDENTIAL_ENTRY_PORT, type CredentialEntryPort } from './credential-entry.js';
import { InventoryService } from './inventory.js';
import { GoodsReceiptsService } from './goods-receipts.js';
import { ReceiptHistoryService } from './receipt-history.js';
import { PriceUpdatesService } from './price-updates.js';
import { PlatformPricesService } from './platform-prices.js';
import { setTrendyolPricePolicy } from './trendyol-price-policy.js';
import { SaleOperationsService } from './sale-operations.js';
import { ManagedImagesService } from './managed-images.js';
import { inspectTrendyolOffline } from './trendyol-offline.js';
import { LocalBackupsService } from './local-backups.js';
import { LocalBackupsController } from './local-backups-controller.js';
import { ProductEditsService } from './product-edits.js';
import { VariantCorrectionsService } from './variant-corrections.js';
import { CheckoutService } from './checkout.js';
import { CheckoutReadController, CHECKOUT_READ_PORT, CHECKOUT_ALLOWED_HEADERS } from './checkout-read.js';
import { SyncService } from './sync.js';
import { MappingService } from './mapping.js';
import { OrderService } from './orders.js';
import { PublicDiscoveryService } from './public-discovery.js';
import {storeContactPolicy} from './store-contact-policy.js';
import {ProductPublicationService} from './product-publication.js';
import {ProductBulkEditsService} from './product-bulk-edits.js';
import {InventoryOperationsController} from './inventory-operations-controller.js';
import {InventoryOperationsService} from './inventory-operations.js';
import {ChannelComparisonsService} from './channel-comparisons.js';
import {ChannelComparisonsController} from './channel-comparisons-controller.js';
import {SyncFailureReportsService} from './sync-failure-reports.js';
import {SyncFailureReportsController} from './sync-failure-reports-controller.js';
import {ChannelRuntimeController} from './channel-runtime-controller.js';
import {ManagedChannelsController,ManagedChannelsService} from './managed-channels.js';
import {managedChannelMode} from './managed-channel-policy.js';
import {CHANNEL_RUNTIME_PORT,type ChannelRuntimePort} from './channel-runtime-port.js';
import {WebsitePublicationService,WEBSITE_PUBLICATION_PORT,type WebsitePublicationPort} from './website-publication-worker.js';
import { StaffListsService } from './staff-lists.js';
import { OrderPoller } from './order-poller.js';
import { sampleServiceIdentity } from './sample-identity.js';
import { INVENTORY_PRODUCT_NAME } from './company-boundary.js';
import { imageRoot, readCompanyImage } from './company-files.js';
import type { NestApplicationOptions } from '@nestjs/common';
const uuid=(s:string)=>canonicalUuid(z.string().uuid().parse(s));
const key=(r:Request)=>r.get('Idempotency-Key');
@Catch()
class SafeErrors implements ExceptionFilter {
 catch(error:unknown,host:ArgumentsHost){
  const res=host.switchToHttp().getResponse<Response>();
   let status=500,message='İşlem tamamlanamadı. Tekrar deneyin; sorun sürerse yöneticiye bildirin.',code:string|undefined;
  if(error instanceof ZodError){status=400;message=error.issues.map(x=>`${x.path.join('.')}: ${x.message}`).slice(0,5).join(' · ');}
   else if(error instanceof HttpException){status=error.getStatus();const body=error.getResponse();message=typeof body==='string'?body:String((body as {message?:unknown}).message??error.message);if([409,410].includes(status)&&typeof body==='object'&&['IDEMPOTENCY_CONFLICT','CATALOG_CHANGED','STAFF_LIST_CHANGED','RECEIPT_REVIEW_CHANGED','RECEIPT_LIMIT_EXCEEDED','PRICE_REVIEW_CHANGED','PRICE_PUBLISH_PENDING','PRICE_LIMIT_EXCEEDED','PRODUCT_EDIT_REVIEW_CHANGED','PRODUCT_EDIT_LIMIT_EXCEEDED','VARIANT_CORRECTION_REVIEW_CHANGED','VARIANT_CORRECTION_INELIGIBLE','VARIANT_CORRECTION_BUSY','VARIANT_CORRECTION_LIMIT_EXCEEDED','VARIANT_CORRECTION_IDENTITY_CONFLICT','VARIANT_CORRECTION_UNVERIFIED','EXTERNAL_DRAFT_CHANGED','EXTERNAL_PRODUCT_TARGET_CHANGED','EXTERNAL_VARIANT_OPTIONS_CONFLICT','EXTERNAL_READ_SUPERSEDED','EXTERNAL_READ_PENDING','PUBLICATION_REVIEW_CHANGED','USER_ACCESS_CHANGED','PUBLICATION_REVIEW_EXPIRED','BULK_EDIT_REVIEW_CHANGED','BULK_EDIT_REVIEW_EXPIRED'].includes(String((body as {code?:unknown}).code)))code=String((body as {code?:unknown}).code);}
  else if(error && typeof error==='object' && 'code' in error){
   if(error.code==='23505'){status=409;message='SKU, barkod, model kodu veya kayıt zaten kullanılıyor.';}
   if(error.code==='22P02'){status=400;message='Kayıt kimliği geçersiz.';}
   if(['40P01','55P03','40001'].includes(String(error.code))){status=503;message='Eşzamanlı işlem var. Aynı işlem anahtarıyla tekrar deneyin.';}
  }
  if(error && typeof error==='object' && 'type' in error){if(error.type==='entity.too.large'){status=413;message='İstek boyutu sınırı aşıldı.';}if(error.type==='entity.parse.failed'){status=400;message='İstek gövdesi geçerli JSON değil.';}}
  if(status===500)console.error('API işlem hatası',error instanceof Error?error.name:'Unknown');
   res.status(status).json({message,...(code?{code}:{})});
 }
}
@Controller('api')
class ApiController {
 constructor(@Inject(Db)private db:Db,@Inject(AuthService)private auth:AuthService,@Inject(CatalogService)private catalog:CatalogService,@Inject(PublicDiscoveryService)private publicDiscovery:PublicDiscoveryService,@Inject(InventoryService)private stock:InventoryService,@Inject(CheckoutService)private checkout:CheckoutService,@Inject(SyncService)private sync:SyncService,@Inject(MappingService)private mapping:MappingService,@Inject(OrderService)private orderService:OrderService,@Inject(StaffListsService)private staffLists:StaffListsService,@Inject(GoodsReceiptsService)private goodsReceipts:GoodsReceiptsService,@Inject(ReceiptHistoryService)private receiptHistory:ReceiptHistoryService,@Inject(PriceUpdatesService)private priceUpdates:PriceUpdatesService,@Inject(ProductEditsService)private productEdits:ProductEditsService,@Inject(VariantCorrectionsService)private variantCorrections:VariantCorrectionsService,@Inject(ProductPublicationService)private publication:ProductPublicationService,@Inject(WebsitePublicationService)private dbWebsitePublication:WebsitePublicationService,@Optional()@Inject(CHANNEL_RUNTIME_PORT)private channelRuntime?:ChannelRuntimePort){}
  @Get('health')async health(){const database=(await this.db.query('SELECT current_database() AS database')).rows[0]?.database;const run=z.string().uuid().safeParse(process.env.ZENTRA_ACCEPTANCE_RUN_ID);return {ok:true,app:'zentra-api',paymentMode:settings.paymentMode,...(process.env.INVENTORY_LOCAL_PROFILE_ID?{version:process.env.INVENTORY_LOCAL_VERSION,localProfileId:process.env.INVENTORY_LOCAL_PROFILE_ID,sourceBase:'75e253253ba85897bb51cabab035956a89714add'}:{}),...(run.success?{acceptanceRunId:canonicalUuid(run.data),databaseScope:typeof database==='string'&&/^zentra_test_[0-9]+$/.test(database)?'isolated-test':'non-test'}:{}),...await sampleServiceIdentity(this.db,database,settings.paymentMode)};}
 @Get('store/policy')async storePolicy(){const company=await this.db.companyProfile();const policy=storeContactPolicy(settings.storeContact,settings);return {companyId:company.id,closedPreview:settings.closedPreview,salesEnabled:policy.onlinePaymentEnabled,...policy};}
 @Get('auth/status')status(){return this.auth.status();}
 @Post('auth/setup')setup(@Body()b:unknown,@Res({passthrough:true})r:Response){return this.auth.setup(b,r);}
 @Post('auth/login')login(@Body()b:unknown,@Res({passthrough:true})r:Response){return this.auth.login(b,r);}
 @Get('auth/me')me(@Req()r:Request){return this.auth.session(r);}
 @Get('company/profile')async companyProfile(@Req()r:Request){
  await this.auth.require(r);
  return {productName:INVENTORY_PRODUCT_NAME,company:await this.db.companyProfile(),...(managedChannelMode()?{features:{managedNewProducts:true}}:{})};
 }
 @Post('auth/logout')logout(@Req()r:Request,@Res({passthrough:true})s:Response){return this.auth.logout(r,s);}
 @Get('users')async users(@Req()r:Request){await this.auth.require(r,true);return this.auth.listUsers();}
 @Post('users')async user(@Body()b:unknown,@Req()r:Request){return this.auth.createUser(b,await this.auth.require(r,true));}
 @Patch('users/:id/access')async userAccess(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return this.auth.updateUserAccess(uuid(id),b,await this.auth.require(r,true),key(r));}
 @Patch('users/:id/permissions')async userPermissions(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return this.auth.updatePermissions(uuid(id),b,await this.auth.require(r,true),key(r));}
 @Get('products')async products(@Query()query:unknown,@Req()r:Request){return this.staffLists.products(query,await this.auth.require(r));}
 @Post('products/publication/preview')async publicationPreview(@Body()b:unknown,@Req()r:Request){return this.publication.preview(b,await this.auth.requireCapability(r,'channel.publish'));}
 @Post('products/bulk-edit/preview')async bulkEditPreview(@Body()b:unknown,@Req()r:Request){return new ProductBulkEditsService(this.db).preview(b,await this.auth.require(r));}
 @Post('products/bulk-edit/commit')async bulkEditCommit(@Body()b:unknown,@Req()r:Request){return new ProductBulkEditsService(this.db).commit(b,await this.auth.require(r),key(r));}
 @Get('products/bulk-edit/attempt')async bulkEditAttempt(@Req()r:Request){return new ProductBulkEditsService(this.db).attempt(await this.auth.require(r),key(r));}
 @Post('products/publication/commit')async publicationCommit(@Body()b:unknown,@Req()r:Request){return this.publication.commit(b,await this.auth.requireCapability(r,'channel.publish'),key(r));}
 @Get('products/publication/attempt')async publicationAttempt(@Req()r:Request){return this.publication.attempt(await this.auth.require(r),key(r));}
 @Get('products/publication/operations/:id')async publicationOperation(@Param('id')id:string,@Req()r:Request){return this.publication.operation(uuid(id),await this.auth.require(r));}
 @Patch('products/:id/channel-content')async channelContent(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return this.publication.channelContent(uuid(id),b,await this.auth.requireCapability(r,'catalog.edit'),key(r));}
 @Get('products/:id/channel-content/attempt')async channelContentAttempt(@Param('id')id:string,@Req()r:Request){return this.publication.channelContentAttempt(uuid(id),await this.auth.require(r),key(r));}
 @Post('products/:id/unarchive')async unarchive(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return this.publication.unarchive(uuid(id),b,await this.auth.requireCapability(r,'catalog.edit'),key(r));}
 @Get('products/create-attempt')async productCreateAttempt(@Req()r:Request){return this.catalog.createAttempt(await this.auth.require(r),key(r));}
 @Get('products/:id')async product(@Param('id')id:string,@Req()r:Request){await this.auth.require(r);return this.catalog.get(uuid(id));}
 @Get('products/:id/variant-identity')async variantIdentity(@Param('id')id:string,@Query()q:unknown,@Req()r:Request){await this.auth.require(r);return this.catalog.identityProposal(uuid(id),q);}
 @Post('products')async create(@Body()b:unknown,@Req()r:Request){return this.catalog.create(b,await this.auth.requireCapability(r,'catalog.edit'),key(r));}
 @Post('products/:id/variants')async addVariant(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){const actor=await this.auth.requireCapability(r,'catalog.edit');return this.catalog.addVariant(uuid(id),b,actor,key(r));}
 @Patch('products/:id')async edit(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return this.catalog.edit(uuid(id),b,await this.auth.requireCapability(r,'catalog.edit'),key(r));}
 @Get('products/:id/edit/attempt')async productEditAttempt(@Param('id')id:string,@Req()r:Request){return this.productEdits.attempt(uuid(id),await this.auth.require(r),key(r));}
 @Post('products/:id/publish')async publish(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return this.catalog.publish(uuid(id),b,await this.auth.requireCapability(r,'channel.publish'),key(r));}
 @Post('products/:id/archive')async archive(@Param('id')id:string,@Req()r:Request){return this.catalog.archive(uuid(id),await this.auth.requireCapability(r,'catalog.edit'),key(r));}
 @Patch('variants/:id/price')async price(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return this.catalog.price(uuid(id),b,await this.auth.requireCapability(r,'price.edit'),key(r));}
 @Get('variants/:id/price/attempt')async priceAttempt(@Param('id')id:string,@Req()r:Request){return this.priceUpdates.attempt(uuid(id),await this.auth.require(r),key(r));}
 @Patch('variants/:id/trendyol-price-policy')async trendyolPricePolicy(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return setTrendyolPricePolicy(this.db,uuid(id),b,await this.auth.requireCapability(r,'price.edit'));}
 @Patch('variants/:id/platform-prices')async platformPrices(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return new PlatformPricesService(this.db).update(uuid(id),b,await this.auth.requireCapability(r,'price.edit'),key(r));}
 @Get('variants/:id/platform-prices/attempt')async platformPriceAttempt(@Param('id')id:string,@Req()r:Request){return new PlatformPricesService(this.db).attempt(uuid(id),await this.auth.require(r),key(r));}
 @Get('variants/:id/trendyol-offline')async trendyolOffline(@Param('id')id:string,@Req()r:Request){await this.auth.require(r);return inspectTrendyolOffline(this.db,uuid(id));}
 @Post('media/images')async uploadImage(@Body()b:unknown,@Req()r:Request){await this.auth.requireCapability(r,'catalog.edit');return new ManagedImagesService(this.db).save(b,r.get('Content-Type')??'');}
 @Patch('variants/:id/catalog-correction')async variantCorrection(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return this.variantCorrections.update(uuid(id),b,await this.auth.requireCapability(r,'catalog.edit'),key(r));}
 @Get('variants/:id/catalog-correction/attempt')async variantCorrectionAttempt(@Param('id')id:string,@Req()r:Request){return this.variantCorrections.attempt(uuid(id),await this.auth.require(r),key(r));}
 @Get('variants/:id/trendyol-mapping')async variantMapping(@Param('id')id:string,@Req()r:Request){await this.auth.require(r);return this.mapping.get(uuid(id));}
 @Patch('variants/:id/trendyol-mapping')async saveMapping(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return this.mapping.save(uuid(id),b,await this.auth.require(r,true));}
 @Get('inventory/stock')async stockList(@Query()query:unknown,@Req()r:Request){return this.staffLists.stock(query,await this.auth.require(r));}
 @Get('inventory/lookup')async receiptLookup(@Query()query:unknown,@Req()r:Request){return this.goodsReceipts.lookup(query,await this.auth.require(r));}
 @Post('inventory/receipts')async goodsReceipt(@Body()b:unknown,@Req()r:Request){return this.goodsReceipts.receive(b,await this.auth.requireCapability(r,'stock.adjust'),key(r));}
 @Get('inventory/receipts/attempt')async receiptAttempt(@Req()r:Request){return this.goodsReceipts.attempt(await this.auth.requireCapability(r,'stock.adjust'),key(r));}
 @Get('inventory/receipts/:id')async goodsReceiptHistory(@Param('id')id:string,@Req()r:Request){return this.receiptHistory.history(uuid(id),await this.auth.require(r));}
 @Post('inventory/:id/adjust')async adjust(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return this.stock.adjust(uuid(id),b,await this.auth.requireCapability(r,'stock.adjust'),key(r));}
 @Post('inventory/:id/allocate')async allocate(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return this.stock.allocate(uuid(id),b,await this.auth.requireCapability(r,'stock.adjust'),key(r));}
 @Post('inventory/:id/safety')async safety(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return this.stock.safety(uuid(id),b,await this.auth.requireCapability(r,'stock.adjust'),key(r));}
 @Get('inventory/movements')async movements(@Query()query:unknown,@Req()r:Request){return this.staffLists.movements(query,await this.auth.require(r));}
 @Get('inventory/issues')async issues(@Query()query:unknown,@Req()r:Request){return this.staffLists.issues(query,await this.auth.require(r));}
 @Get('inventory/shortfalls')async shortfalls(@Query('all')all:string|undefined,@Req()r:Request){await this.auth.require(r);return {items:await this.stock.shortfalls(all==='true')};}
 @Post('inventory/shortfalls/:id/settle')async settleShortfall(@Param('id')id:string,@Req()r:Request){return this.stock.settleShortfall(uuid(id),await this.auth.requireCapability(r,'stock.adjust'));}
 @Post('inventory/issues/:id/resolve')async resolve(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return this.stock.resolveIssue(uuid(id),b,await this.auth.requireCapability(r,'stock.adjust'));}
 @Get('dashboard')async dashboard(@Req()r:Request){await this.auth.require(r);const row=(await this.db.query(`SELECT (SELECT count(*)::int FROM products) AS products,(SELECT count(*)::int FROM variants) AS variants,
  (SELECT coalesce(sum(balance),0)::int FROM inventory_balances) AS "stockUnits",
  (SELECT coalesce(sum(CASE WHEN suspended THEN 0 ELSE greatest(0,balance-reserved-allocated-safety) END),0)::int FROM inventory_balances) AS "availableUnits",
  (SELECT count(*)::int FROM stock_issues WHERE resolved_at IS NULL) AS "openIssues",
  (SELECT count(*)::int FROM sync_jobs WHERE status NOT IN ('succeeded','superseded')) AS "pendingJobs"`)).rows[0];return row;}
 @Get('sync/jobs')async jobs(@Req()r:Request){await this.auth.require(r);return this.sync.jobs();}
 @Post('sync/jobs/:id/retry')async retry(@Param('id')id:string,@Req()r:Request){return this.sync.retry(uuid(id),await this.auth.require(r,true));}
 @Post('sync/taxonomy/refresh')async taxonomy(@Body()b:unknown,@Req()r:Request){const actor=await this.auth.require(r,true);const i=z.object({part:z.enum(['categories','brands','brandName','attributes','values']).optional(),name:z.string().trim().min(1).max(150).regex(/^[^\u0000-\u001f\u007f]+$/u).optional(),categoryId:z.number().int().positive().optional(),attributeId:z.number().int().positive().optional(),page:z.number().int().min(0).optional()}).strict().refine(i=>(i.part==='brandName')===(i.name!==undefined),'Tam marka adı yalnızca marka aramasında gereklidir.').parse(b);return this.db.tx(async c=>{const id=await enqueue(c,'taxonomy_refresh',null,null,1,{...i,...(managedChannelMode()?{managedTaxonomy:true}:{})});await audit(c,actor.id,'taxonomy.refresh',id,i);return {id};});}
 @Get('sync/taxonomy')async cachedTaxonomy(@Req()r:Request){await this.auth.require(r);return this.sync.cachedTaxonomy();}
 @Get('settings/status')async settingsStatus(@Req()r:Request){await this.auth.require(r);const s=await this.sync.status();return {environment:settings.production?'production':'local',payment:{mode:settings.storeContact.mode==='whatsapp'?'disabled':settings.paymentMode,providerConfigured:false},websitePublication:await this.dbWebsitePublication.readiness(),trendyol:{...s,configured:s.credentialsConfigured,orderImport:await new OrderPoller(this.db,{runtime:this.channelRuntime}).status()},recoveryMode:(await this.db.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0]?.value};}
 @Get('website/publication/status')async websitePublicationStatus(@Req()r:Request){await this.auth.require(r);return this.dbWebsitePublication.readiness();}
 @Get('audit')async auditLog(@Query()query:unknown,@Req()r:Request){return this.staffLists.audit(query,await this.auth.require(r,true));}
  @Get('orders')async orders(@Query()query:unknown,@Req()r:Request){return this.staffLists.orders(query,await this.auth.require(r));}
  @Get('orders/review')async orderReview(@Query()query:unknown,@Req()r:Request){return this.staffLists.orderReview(query,await this.auth.require(r));}
  @Get('orders/:id')async order(@Param('id')id:string,@Req()r:Request){await this.auth.require(r);return this.orderService.detail(uuid(id));}
  @Get('orders/:id/operations')async saleOperations(@Param('id')id:string,@Req()r:Request){await this.auth.require(r);return new SaleOperationsService(this.db).get(uuid(id));}
  @Patch('orders/:id/operations')async saveSaleOperations(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return new SaleOperationsService(this.db).update(uuid(id),b,await this.auth.require(r,true),key(r));}
  @Get('orders/:id/operations/attempt')async saleOperationsAttempt(@Param('id')id:string,@Req()r:Request){return new SaleOperationsService(this.db).attempt(uuid(id),await this.auth.require(r,true),key(r));}
 @Get('store/products')store(){return this.catalog.list('',true);}
 @Get('store/discovery')storeDiscovery(@Query()query:unknown){return this.publicDiscovery.discover(query);}
 @Get('store/products/:id')storeProduct(@Param('id')id:string){return this.publicDiscovery.detail(id);}
 @Get('store/cart-products')storeCartProducts(@Query()query:unknown){return this.publicDiscovery.cartProducts(query);}
 @Post('store/checkout')buy(@Body()b:unknown,@Req()r:Request){return this.checkout.create(b,key(r));}
 @Post('store/checkout/:id/test-complete')complete(@Param('id')id:string,@Body()b:unknown,@Req()r:Request){return this.checkout.complete(uuid(id),b,key(r));}
}
@Module({controllers:[ApiController,CheckoutReadController,ExternalProductsController,CredentialEntryController,LocalBackupsController,InventoryOperationsController,ChannelRuntimeController,ManagedChannelsController,ChannelComparisonsController,SyncFailureReportsController],providers:[Db,AuthService,CatalogService,PublicDiscoveryService,InventoryService,CheckoutService,{provide:CHECKOUT_READ_PORT,useExisting:CheckoutService},SyncService,MappingService,OrderService,StaffListsService,GoodsReceiptsService,ReceiptHistoryService,PriceUpdatesService,ProductEditsService,VariantCorrectionsService,ExternalProductsService,ExternalReadService,CredentialEntryService,LocalBackupsService,InventoryOperationsService,ProductPublicationService,ChannelComparisonsService,SyncFailureReportsService,WebsitePublicationService,ManagedChannelsService]})
export class ApiModule {
 static withPorts(options:{approvedReadPort?:ApprovedReadPort;credentialEntryPort?:CredentialEntryPort;channelRuntimePort?:ChannelRuntimePort;websitePublicationPort?:WebsitePublicationPort}):DynamicModule {
  return {module:ApiModule,providers:[...(options.approvedReadPort?[{provide:APPROVED_READ_PORT,useValue:options.approvedReadPort}]:[]),...(options.credentialEntryPort?[{provide:CREDENTIAL_ENTRY_PORT,useValue:options.credentialEntryPort}]:[]),...(options.channelRuntimePort?[{provide:CHANNEL_RUNTIME_PORT,useValue:options.channelRuntimePort}]:[]),...(options.websitePublicationPort?[{provide:WEBSITE_PUBLICATION_PORT,useValue:options.websitePublicationPort}]:[])]};
 }
 static withApprovedRead(port:ApprovedReadPort):DynamicModule{return this.withPorts({approvedReadPort:port});}
 static withCredentialEntry(port:CredentialEntryPort):DynamicModule{return this.withPorts({credentialEntryPort:port});}
}
export async function bootstrap(port=settings.port,options:{approvedReadPort?:ApprovedReadPort;credentialEntryPort?:CredentialEntryPort;channelRuntimePort?:ChannelRuntimePort;websitePublicationPort?:WebsitePublicationPort;httpsOptions?:NestApplicationOptions['httpsOptions']}={}){
 checkConfiguration();const app=await NestFactory.create(options.approvedReadPort||options.credentialEntryPort||options.channelRuntimePort||options.websitePublicationPort?ApiModule.withPorts(options):ApiModule,{logger:['error','warn'],bodyParser:false,...(options.httpsOptions?{httpsOptions:options.httpsOptions}:{})});
 try { await app.get(Db).companyProfile(); } catch(error) { await app.close(); throw error; }
 // Local HTTPS shares the localhost hostname with other applications. Do not
 // persist a domain-wide HSTS policy that would break their HTTP fallback ports.
 app.use(helmet({crossOriginResourcePolicy:{policy:'cross-origin'},...(settings.localProfileFile?{strictTransportSecurity:false}:{})}));
 app.enableCors({origin:settings.origins,credentials:true,allowedHeaders:[...CHECKOUT_ALLOWED_HEADERS],methods:['GET','POST','PATCH','OPTIONS']});
 app.use((req:Request,res:Response,next:NextFunction)=>{const origin=req.get('Origin');if(!['GET','HEAD','OPTIONS'].includes(req.method)&&origin&&!settings.origins.includes(origin)){res.status(403).json({message:'Bu adresten işlem kabul edilmiyor.'});return;}res.setHeader('Cache-Control','no-store');next();});
 app.use(['/api/store/checkout','/api/store/contact'],(_req:Request,res:Response,next:NextFunction)=>{if(settings.closedPreview||!storeContactPolicy(settings.storeContact,settings).onlinePaymentEnabled){res.status(503).json({code:settings.closedPreview?'STORE_CLOSED_PREVIEW':'ONLINE_CHECKOUT_DISABLED',message:'Çevrim içi satış ve rezervasyon bu ortamda kapalı. WhatsApp bağlantısı yalnız sizin başlattığınız iletişimi açar.'});return;}next();});
 app.use('/api/settings/trendyol/credential-entry',rateLimit({windowMs:60_000,limit:20,standardHeaders:'draft-8',legacyHeaders:false,message:{message:'İstek sınırı aşıldı; lütfen bekleyin.'}}),express.json({limit:'8kb'}));
 app.use('/api/media/images',rateLimit({windowMs:60_000,limit:20,standardHeaders:'draft-8',legacyHeaders:false}),express.raw({type:['image/png','image/jpeg'],limit:'10mb'}));
 app.use('/api/backups',rateLimit({windowMs:60_000,limit:8,skip:(req:Request)=>req.method!=='POST',standardHeaders:'draft-8',legacyHeaders:false}));
 app.use(['/api/inventory/operations/import/preview','/api/inventory/operations/import/commit'],express.json({limit:'6mb'}));
 app.use(['/api/inventory/operations/import/xlsx/preview','/api/inventory/operations/import/xlsx/commit'],express.json({limit:'12mb'}));
 app.use(express.json({limit:'256kb'}));app.use(cookieParser());
 app.use(['/api/auth/login','/api/auth/setup'],rateLimit({windowMs:60_000,limit:20,skip:(req:Request)=>req.method!=='POST',standardHeaders:'draft-8',legacyHeaders:false,message:{message:'Çok fazla giriş denemesi. Bir dakika sonra tekrar deneyin.'}}));
 app.use('/api/store',rateLimit({windowMs:60_000,limit:120,standardHeaders:'draft-8',legacyHeaders:false,message:{message:'İstek sınırı aşıldı; lütfen bekleyin.'}}));
 app.use('/images',async (req:Request,res:Response)=>{
  try {
   if (!['GET','HEAD'].includes(req.method)) {res.sendStatus(405);return;}
   const profile=await app.get(Db).companyProfile();
   const filename=decodeURIComponent(req.path.slice(1));
   const image=await readCompanyImage(imageRoot(profile.id,settings.companyFilesRoot,resolve(apiRoot,'../../public/images')),filename);
   res.type(image.type).setHeader('X-Content-Type-Options','nosniff');res.send(image.bytes);
  } catch {res.status(404).json({message:'Görsel bulunamadı.'});}
 });
 app.useGlobalFilters(new SafeErrors());app.enableShutdownHooks(undefined,{useProcessExit:true});if(['0.0.0.0','::','[::]',''].includes(String(settings.host??'').trim()))console.warn('[zentra] WARNING: the API is listening on all network interfaces ('+String(settings.host)+'). Publish it only on loopback, inside a container network or behind a TLS reverse proxy, and restrict ALLOWED_ORIGINS.');await app.listen(port,settings.host);
 console.log(`ZENTRA API hazır: ${await app.getUrl()} (ödeme: ${settings.paymentMode})`);return app;
}
if(process.env.ZENTRA_NO_LISTEN!=='true')bootstrap().catch(()=>{console.error('API başlatılamadı. Yerel kurulum ve veritabanını kontrol edin.');process.exitCode=1;});
