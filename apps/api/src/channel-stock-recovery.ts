import {ConflictException} from '@nestjs/common';
import type {Tx} from './db.js';

/** Called only inside the existing human-reasoned stock issue resolution Tx.
 * This does not contact a provider, restore stock or clear any issue itself.
 */
export async function assertChannelStockRecovery(c:Tx,variantId:string):Promise<{jobId:string;verifiedAt:Date;orderCompletedThrough:number}>{
 const fail=()=>new ConflictException('Kanal çakışması için güncel sıfır miktar okuması ve sonrasındaki sipariş uzlaştırması gerekli. Güvenlik durdurmasının sonucunu yeniden okuyup tekrar gözden geçirin.');
 if((await c.query("SELECT value FROM system_state WHERE key='recovery_mode' FOR SHARE")).rows[0]?.value===true)throw fail();
 const proof=(await c.query(`SELECT j.id,j.dispatched_at,j.updated_at,l.verified_at,l.observed_quantity,v.barcode,j.dispatch_payload
  FROM sync_jobs j JOIN variants v ON v.id=j.variant_id JOIN channel_listings l ON l.variant_id=v.id
  WHERE j.variant_id=$1 AND j.status='safety_stopped' AND j.phase='verified' AND j.dispatch_payload->'stock'->>'zeroSafety'='true'
  ORDER BY j.updated_at DESC,j.id DESC LIMIT 1`,[variantId])).rows[0];
 if(!proof||proof.observed_quantity!==0||!proof.verified_at||!proof.dispatched_at||Date.now()-new Date(proof.verified_at).getTime()>60000||new Date(proof.verified_at).getTime()>Date.now()+1000||proof.dispatch_payload?.items?.length!==1||proof.dispatch_payload.items[0]?.barcode!==proof.barcode||proof.dispatch_payload.items[0]?.quantity!==0)throw fail();
 const latest=(await c.query("SELECT max(created_at) AS at FROM stock_issues WHERE variant_id=$1 AND kind='channel_stock_conflict' AND resolved_at IS NULL",[variantId])).rows[0]?.at;
 if(latest&&new Date(latest).getTime()>new Date(proof.verified_at).getTime())throw fail();
 if((await c.query("SELECT 1 FROM sync_jobs WHERE variant_id=$1 AND (status IN ('unknown','processing','dispatching','polling','verifying') OR status='manual_review' AND dispatch_token IS NOT NULL) LIMIT 1",[variantId])).rowCount)throw fail();
 const binding=(await c.query("SELECT environment,seller_id FROM inventory_integrations WHERE provider='trendyol'")).rows[0];if(!binding)throw fail();
 const progress=(await c.query('SELECT value FROM system_state WHERE key=$1',[`trendyol_order_poll:${binding.environment}:${binding.seller_id}`])).rows[0]?.value;
 if(!progress||!Number.isSafeInteger(progress.completedThrough)||progress.completedThrough<Math.max(Date.now()-60000,new Date(proof.verified_at).getTime())||progress.completedThrough>Date.now()+1000||progress.lastError||progress.failures>0)throw fail();
 if((await c.query("SELECT 1 FROM integration_inbox WHERE source=$1 AND status='pending' LIMIT 1",[`trendyol-order:${binding.seller_id}`])).rowCount)throw fail();
 return{jobId:proof.id,verifiedAt:proof.verified_at,orderCompletedThrough:progress.completedThrough};
}
