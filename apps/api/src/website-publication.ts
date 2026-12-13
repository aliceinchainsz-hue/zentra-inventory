import {BadRequestException,ConflictException} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {Tx} from './db.js';
import {canonicalUuid} from './db.js';
import {managedChannelMode} from './managed-channel-policy.js';

export const WEBSITE_PUBLICATION_KIND='catalog_snapshot';
export const WEBSITE_PUBLICATION_REVISION_KEY='website_publication_revision_v1';
const eventInput=z.object({operationId:z.string().min(1).max(200).refine(value=>![...value].some(character=>character.charCodeAt(0)<32||character.charCodeAt(0)===127)),causeProductIds:z.array(z.string().uuid().transform(canonicalUuid)).max(2000),authorizerId:z.string().uuid().transform(canonicalUuid).nullable()}).strict();
export type WebsitePublicationEvent=z.infer<typeof eventInput>;
export type WebsiteEnqueueReceipt={jobId:string;revision:number;state:'pending'|'blocked'|'failed'|'unknown'|'processing'|'dispatching'|'succeeded'|'superseded'|'manual_review'|'cancelled'};

/** Called inside the existing business transaction. This creates an intent,
 * never a deployment binding, signer, credential or external publication. The
 * initiating actor is audit context; only an explicitly approved port can
 * supply the integration's current publishing authority at drain time. */
export async function enqueueWebsitePublication(c:Tx,raw:WebsitePublicationEvent):Promise<WebsiteEnqueueReceipt>{
 const input=eventInput.parse(raw),causes=[...new Set(input.causeProductIds)].sort();
 await c.query("INSERT INTO system_state(key,value) VALUES($1,'{\"revision\":0}') ON CONFLICT(key) DO NOTHING",[WEBSITE_PUBLICATION_REVISION_KEY]);
 const current=(await c.query('SELECT value FROM system_state WHERE key=$1 FOR UPDATE',[WEBSITE_PUBLICATION_REVISION_KEY])).rows[0]?.value;
 const revision=z.object({revision:z.number().int().min(0).max(2147483647)}).strict().safeParse(current);if(!revision.success)throw new ConflictException('WEBSITE_PUBLICATION_REVISION_INVALID');
 const existing=(await c.query("SELECT id,target_version,status,payload,dispatch_token FROM sync_jobs WHERE channel='website' AND kind='catalog_snapshot' AND payload->>'operationId'=$1 ORDER BY created_at,id LIMIT 1 FOR UPDATE",[input.operationId])).rows[0];
 if(existing){
  if(existing.payload?.initiatorId!==input.authorizerId)throw new ConflictException('WEBSITE_OPERATION_INITIATOR_CONFLICT');
  if(!existing.payload?.snapshot&&existing.dispatch_token==null&&['pending','blocked'].includes(existing.status)){const merged=[...new Set([...(existing.payload?.causeProductIds??[]),...causes])].sort();if(merged.length>2000)throw new BadRequestException('WEBSITE_OPERATION_CAUSE_LIMIT');await c.query("UPDATE sync_jobs SET payload=jsonb_set(payload,'{causeProductIds}',$2::jsonb),updated_at=now() WHERE id=$1",[existing.id,JSON.stringify(merged)]);}
  return {jobId:existing.id,revision:existing.target_version,state:existing.status};
 }
 if(revision.data.revision===2147483647)throw new ConflictException('WEBSITE_PUBLICATION_REVISION_EXHAUSTED');
 const next=revision.data.revision+1,id=randomUUID();
 await c.query('UPDATE system_state SET value=$2 WHERE key=$1',[WEBSITE_PUBLICATION_REVISION_KEY,JSON.stringify({revision:next})]);
 await c.query("INSERT INTO sync_jobs(id,channel,kind,product_id,variant_id,target_version,payload,status,phase) VALUES($1,'website','catalog_snapshot',NULL,NULL,$2,$3,'pending','prepare')",[id,next,JSON.stringify({format:'zn-website-publication-intent-v1',operationId:input.operationId,causeProductIds:causes,initiatorId:input.authorizerId,revision:next,...(managedChannelMode()?{scope:'managed-new-products'}:{})})]);
 return {jobId:id,revision:next,state:'pending'};
}
