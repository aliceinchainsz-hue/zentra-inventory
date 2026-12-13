import { z } from 'zod';
import type { IntegrationIdentity } from './company-integration.js';
import type { CategoryDimensions } from './external-product-input.js';

export const readPageInput=z.object({
  page:z.number().int().min(0).max(10000).default(0),size:z.number().int().min(1).max(100).default(100),
  nextPageToken:z.string().min(1).max(8192).optional(),
}).strict().refine(v=>v.nextPageToken!==undefined||v.page*v.size<=10000);
export type ReadPageInput=z.infer<typeof readPageInput>;
export interface ApprovedReadPort {
  readonly identity:IntegrationIdentity;
  readonly rules:CategoryDimensions[];
  available?(): Promise<boolean>;
  read(query:ReadPageInput,signal:AbortSignal):Promise<unknown>;
}

/** Read-only V2 composition. Transport is mandatory and has no default fetch or
 * credential discovery. This slice supplies it only from synthetic test servers.
 */
export class ApprovedV2Adapter implements ApprovedReadPort {
  readonly identity:IntegrationIdentity;
  readonly rules:CategoryDimensions[];
  constructor(identity:IntegrationIdentity,rules:CategoryDimensions[],private readonly transport:typeof fetch) {
    identity=z.object({companyId:z.string().uuid().transform(v=>v.toLowerCase()),sellerId:z.string().regex(/^[1-9][0-9]{0,18}$/),environment:z.enum(['stage','production'])}).strict().parse(identity);
    if(typeof transport!=='function')throw new Error('EXTERNAL_READ_TRANSPORT_REQUIRED');
    this.identity=Object.freeze({...identity});this.rules=rules.map(v=>Object.freeze({...v}));
  }
  async read(input:ReadPageInput,signal:AbortSignal) {
    const query=readPageInput.parse(input),params=new URLSearchParams({size:String(query.size)});
    if(query.nextPageToken)params.set('nextPageToken',query.nextPageToken);else params.set('page',String(query.page));
    const host=this.identity.environment==='stage'?'stageapigw.trendyol.com':'apigw.trendyol.com';
    const combined=AbortSignal.any([signal,AbortSignal.timeout(15000)]);combined.throwIfAborted();
    const response=await this.transport(`https://${host}/integration/product/sellers/${this.identity.sellerId}/products/approved?${params}`,{
      method:'GET',redirect:'error',cache:'no-store',signal:combined,headers:{Accept:'application/json'},
    });
    combined.throwIfAborted();if(!response.ok)throw new Error('EXTERNAL_READ_REJECTED');
    const raw:unknown=await response.json();combined.throwIfAborted();return raw;
  }
}
