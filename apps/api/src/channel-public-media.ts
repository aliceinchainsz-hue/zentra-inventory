import {z} from 'zod';
import type {Db} from './db.js';
import {publicOrigin,mediaPath} from '../../../packages/publication-contract/contract.mjs';
import {WEBSITE_PUBLIC_MEDIA_RECEIPT_KEY,type WebsitePublicationPort} from './website-publication-worker.js';
import {inspectWebsiteMedia,readLocalWebsiteMedia,validLocalWebsiteImage} from './website-publication-snapshot.js';
import {publicHttpsImage} from './channels/public-images.js';
import {fail} from './channels/validation.js';
type Publication=Pick<WebsitePublicationPort,'configurationApproved'|'scope'|'publicOrigin'|'readMedia'>;
const timestamp=z.string().refine(v=>Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v);
const descriptor=z.object({localPath:z.string().refine(validLocalWebsiteImage),publicPath:z.string(),sha256:z.string().regex(/^[a-f0-9]{64}$/),mime:z.enum(['image/png','image/jpeg']),bytes:z.number().int().positive().max(10*1024*1024)}).strict();
const proofSchema=z.object({format:z.literal('zn-website-public-media-receipt-v1'),companyId:z.string().uuid(),publicationId:z.string().uuid(),publicOrigin:z.string(),revision:z.number().int().positive(),digest:z.string().regex(/^[a-f0-9]{64}$/),capturedAt:timestamp,acknowledgedAt:timestamp,media:z.array(descriptor).max(20000)}).strict();
/** No upload or arbitrary URL probe: a durable exact ACK and current owned bytes
 * are required before a local image becomes a URL for an approved public origin. */
export async function resolvePublishedChannelImages(db:Pick<Db,'query'|'companyProfile'>,images:readonly string[],publication?:Publication|null):Promise<string[]>{
 const invalid=()=>fail('images','PUBLISHED_MEDIA_PROOF_REQUIRED','Yerel fotoğraf için bu firmaya ait onaylı kamu yayını ve güncel dosya özeti doğrulanmalı.');
 if(!Array.isArray(images)||images.length<1||images.length>8)return invalid();
 if(images.every(publicHttpsImage))return [...images];
 if(!publication||publication.configurationApproved!==true)return invalid();
 let origin:string;try{origin=publicOrigin(publication.publicOrigin);}catch{return invalid();}
 const company=await db.companyProfile();if(publication.scope.companyId!==company.id)return invalid();
 const parsed=proofSchema.safeParse((await db.query('SELECT value FROM system_state WHERE key=$1',[WEBSITE_PUBLIC_MEDIA_RECEIPT_KEY])).rows[0]?.value);if(!parsed.success)return invalid();
 const proof=parsed.data;if(proof.companyId!==company.id||proof.publicationId!==publication.scope.publicationId||proof.publicOrigin!==origin||Date.parse(proof.acknowledgedAt)<Date.parse(proof.capturedAt)||Date.parse(proof.acknowledgedAt)>Date.now()+60000||new Set(proof.media.map(v=>v.localPath)).size!==proof.media.length||proof.media.some(v=>v.publicPath!==mediaPath(v)))return invalid();
 if((await db.query("SELECT 1 FROM sync_jobs WHERE channel='website' AND kind='catalog_snapshot' AND target_version>$1 AND dispatch_token IS NOT NULL AND status IN ('processing','dispatching','unknown','manual_review','retrying') LIMIT 1",[proof.revision])).rowCount)return invalid();
 const result:string[]=[];
 for(const image of images){if(publicHttpsImage(image)){result.push(image);continue;}if(!validLocalWebsiteImage(image))return invalid();const entry=proof.media.find(v=>v.localPath===image);if(!entry)return invalid();
  let inspected;try{inspected=await inspectWebsiteMedia(image,publication.readMedia??readLocalWebsiteMedia);}catch{return invalid();}
  if(inspected.descriptor.sha256!==entry.sha256||inspected.descriptor.mime!==entry.mime||inspected.descriptor.bytes!==entry.bytes)return invalid();const url=origin+entry.publicPath;if(!publicHttpsImage(url))return invalid();result.push(url);
 }
 return result;
}
