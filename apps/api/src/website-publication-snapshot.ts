import {canonicalBytes,LIMITS,MEDIA_PATH,mediaPath,sha256,validateImage,validateManifest,type MediaDescriptor,type PublicContact,type PublicManifest,type PublicProduct,type ReplicaScope} from '../../../packages/publication-contract/contract.mjs';
import type {Tx} from './db.js';
import {settings} from './config.js';
import {imageRoot,readCompanyImage} from './company-files.js';
import {isAbsolute} from 'node:path';
import {managedCatalogFilter} from './managed-channel-policy.js';

export class WebsiteSnapshotError extends Error {constructor(readonly code:string){super(code);}}
export type WebsiteMediaReader=(path:string)=>Promise<{bytes:Buffer;type:string}>;
export type WebsiteMediaSource=MediaDescriptor&{localPath:string;publicPath:string};
export type FrozenWebsiteSnapshot={manifest:PublicManifest;digest:string;capturedAt:string;mediaSources:WebsiteMediaSource[]};
const error=(code:string):never=>{throw new WebsiteSnapshotError(code);};
export function validLocalWebsiteImage(path:unknown):path is string{return typeof path==='string'&&/^\/images\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.(?:png|jpg|jpeg)$/.test(path)&&path.slice('/images/'.length).length<=120&&!path.includes('..');}
export async function readLocalWebsiteMedia(path:string){
 if(!validLocalWebsiteImage(path)||!settings.companyFilesRoot||!isAbsolute(settings.companyFilesRoot))error('WEBSITE_LOCAL_MEDIA_UNAVAILABLE');
 return readCompanyImage(imageRoot(settings.companyId,settings.companyFilesRoot,''),path.slice('/images/'.length));
}
function paths(value:unknown):string[]{if(!Array.isArray(value))return error('WEBSITE_LOCAL_MEDIA_REQUIRED');if(value.length>20||value.some(path=>!validLocalWebsiteImage(path)))return error('WEBSITE_LOCAL_MEDIA_REQUIRED');if(new Set(value).size!==value.length)return error('WEBSITE_DUPLICATE_IMAGE');return value as string[];}
export async function inspectWebsiteMedia(path:string,reader:WebsiteMediaReader):Promise<{descriptor:MediaDescriptor;bytes:Buffer}>{
 if(!validLocalWebsiteImage(path))error('WEBSITE_LOCAL_MEDIA_REQUIRED');const matched=MEDIA_PATH.exec(path);let file;
 try{file=await reader(path);}catch{error('WEBSITE_LOCAL_MEDIA_UNAVAILABLE');}
 if(!file||!Buffer.isBuffer(file.bytes))error('WEBSITE_LOCAL_MEDIA_INVALID');
 const descriptor:MediaDescriptor={sha256:sha256(file!.bytes),mime:path.endsWith('.png')?'image/png':'image/jpeg',bytes:file!.bytes.length};
 if(file!.type!==descriptor.mime||descriptor.bytes<1||descriptor.bytes>LIMITS.mediaBytes||matched&&matched[1]!==descriptor.sha256)error('WEBSITE_LOCAL_MEDIA_HASH_MISMATCH');
 try{validateImage(file!.bytes,descriptor.mime);}catch{error('WEBSITE_LOCAL_MEDIA_INVALID');}return {descriptor,bytes:file!.bytes};
}
const projection=`SELECT p.id,COALESCE(p.website_override->>'title',p.name) AS name,COALESCE(p.website_override->>'description',p.description) AS description,p.brand,p.category,p.model_code AS "modelCode",COALESCE(p.website_override->'images',p.images) AS images,
 (p.website_published=true AND p.status='active') AS visible,p.trendyol_desired,COALESCE(p.trendyol_override->'images',p.images) AS trendyol_images,
 COALESCE(jsonb_agg(jsonb_build_object('id',v.id,'sku',v.sku,'barcode',v.barcode,'options',v.options,'priceCents',v.price_cents,'listPriceCents',v.list_price_cents,'vatRate',v.vat_rate,'origin',v.origin,
 'available',CASE WHEN b.variant_id IS NULL OR b.suspended THEN 0 ELSE greatest(0,b.balance-b.reserved-b.safety-b.allocated) END) ORDER BY v.id) FILTER(WHERE v.id IS NOT NULL),'[]') AS variants
 FROM products p LEFT JOIN variants v ON v.product_id=p.id AND p.website_published=true AND p.status='active' LEFT JOIN inventory_balances b ON b.variant_id=v.id
 WHERE ((p.website_published=true AND p.status='active') OR (p.trendyol_desired=true AND p.status<>'archived')) /*MANAGED_SCOPE*/ GROUP BY p.id ORDER BY p.id`;

/** Caller starts REPEATABLE READ before reading. Explicit SQL allowlist never
 * reads users, orders, costs, provider mappings/keys or raw stock components. */
export async function captureWebsiteSnapshot(c:Tx,options:{scope:ReplicaScope;revision:number;generatedAt:string;contact:PublicContact;readMedia:WebsiteMediaReader;includeTrendyolMedia?:boolean}):Promise<FrozenWebsiteSnapshot>{
 const filter=managedCatalogFilter();const counts=(await c.query(`SELECT count(*) FILTER(WHERE p.website_published=true AND p.status='active')::int AS products,count(*)::int AS media_products,(SELECT count(*)::int FROM variants v JOIN products p ON p.id=v.product_id WHERE p.website_published=true AND p.status='active' ${filter}) AS variants FROM products p WHERE ((p.website_published=true AND p.status='active') OR (p.trendyol_desired=true AND p.status<>'archived')) ${filter}`)).rows[0];
 if(counts.products>LIMITS.products||counts.variants>LIMITS.variants||counts.media_products>LIMITS.media)error('WEBSITE_CATALOG_LIMIT');
 const rows=(await c.query(projection.replace('/*MANAGED_SCOPE*/',filter))).rows,products:PublicProduct[]=[],allPaths=new Set<string>();
 for(const row of rows){
  if(row.visible){const images=paths(row.images);for(const path of images)allPaths.add(path);products.push({id:row.id,name:row.name,description:row.description,brand:row.brand,category:row.category,modelCode:row.modelCode,images,status:'active',websitePublished:true,variants:row.variants});}
  if(options.includeTrendyolMedia!==false&&row.trendyol_desired)for(const path of paths(row.trendyol_images))allPaths.add(path);
 }
 if(allPaths.size>LIMITS.media)error('WEBSITE_MEDIA_LIMIT');const descriptors=new Map<string,MediaDescriptor>(),mediaSources:WebsiteMediaSource[]=[];let totalBytes=0;
 for(const path of [...allPaths].sort()){const {descriptor}=await inspectWebsiteMedia(path,options.readMedia),old=descriptors.get(descriptor.sha256);if(old&&(old.mime!==descriptor.mime||old.bytes!==descriptor.bytes))error('WEBSITE_MEDIA_IDENTITY_CONFLICT');mediaSources.push({...descriptor,localPath:path,publicPath:mediaPath(descriptor)});if(!old){descriptors.set(descriptor.sha256,descriptor);totalBytes+=descriptor.bytes;if(totalBytes>LIMITS.capacityBytes)error('WEBSITE_MEDIA_CAPACITY_LIMIT');}}
 const publicPaths=new Map(mediaSources.map(media=>[media.localPath,media.publicPath]));for(const product of products)product.images=product.images.map(path=>publicPaths.get(path)!);
 const manifest:PublicManifest={format:'zentra-public-catalog-v1',...options.scope,revision:options.revision,generatedAt:options.generatedAt,contact:structuredClone(options.contact),products,media:[...descriptors.values()].sort((a,b)=>a.sha256.localeCompare(b.sha256))};
 try{validateManifest(manifest,options.scope,Date.parse(options.generatedAt));}catch{error('WEBSITE_PUBLIC_PROJECTION_INVALID');}const bytes=canonicalBytes(manifest);if(bytes.length>LIMITS.manifestBytes)error('WEBSITE_MANIFEST_LIMIT');return {manifest,digest:sha256(bytes),capturedAt:manifest.generatedAt,mediaSources};
}
export async function preflightFrozenWebsiteMedia(snapshot:FrozenWebsiteSnapshot,reader:WebsiteMediaReader){
 const result=new Map<string,Buffer>();let total=0;for(const source of snapshot.mediaSources){const inspected=await inspectWebsiteMedia(source.localPath,reader);if(inspected.descriptor.sha256!==source.sha256||inspected.descriptor.bytes!==source.bytes||inspected.descriptor.mime!==source.mime||mediaPath(inspected.descriptor)!==source.publicPath)error('WEBSITE_LOCAL_MEDIA_HASH_MISMATCH');if(!result.has(source.sha256)){total+=source.bytes;if(total>LIMITS.capacityBytes)error('WEBSITE_MEDIA_CAPACITY_LIMIT');result.set(source.sha256,inspected.bytes);}}for(const descriptor of snapshot.manifest.media)if(!result.has(descriptor.sha256))error('WEBSITE_LOCAL_MEDIA_UNAVAILABLE');return result;
}
