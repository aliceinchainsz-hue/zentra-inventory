export const comparisonFields=[
 ['websiteSalePrice','website','Web satış fiyatı','cents','price'],['websiteListPrice','website','Web liste fiyatı','cents','price'],
 ['trendyolSalePrice','trendyol','Trendyol satış fiyatı','cents','price'],['trendyolListPrice','trendyol','Trendyol liste fiyatı','cents','price'],
 ['trendyolQuantity','trendyol','Trendyol satılabilir adet hedefi','units','allocation'],
 ['websiteTitle','website','Başlık','text',null],['websiteDescription','website','Açıklama','text',null],['websiteImages','website','Fotoğraf sırası','images',null],
 ['trendyolTitle','trendyol','Başlık','text',null],['trendyolDescription','trendyol','Açıklama','text',null],['trendyolImages','trendyol','Fotoğraf sırası','images',null],
] as const;
export type ComparisonKey=typeof comparisonFields[number][0];
type Value=number|string|string[];
export type ChannelComparisonField={key:ComparisonKey;channel:'website'|'trendyol';label:string;owner:'Inventory';unit:'cents'|'units'|'text'|'images';target:Value;observed:Value|null;state:'match'|'different'|'pending'|'unknown';reason:string;observedAt:string|null;freshness:'fresh'|'stale'|'missing'|'invalid';ageSeconds:number|null;pendingKinds:string[];pendingTarget:number|null;resolution:'price'|'allocation'|null};
export type ChannelComparisonData={format:'zn-channel-comparison-v1';companyId:string;actorId:string;productId:string;variantId:string;sku:string;barcode:string;readAt:string;freshnessSeconds:60;inventory:{balance:number;reserved:number;safety:number;allocatedCapacity:number;awaitingOrders:number;suspended:boolean;websiteAvailable:number;trendyolTarget:number;allocationShortfall:boolean};pending:{count:number;kinds:string[]};fields:ChannelComparisonField[];attribution:'not-established';providerContacted:false;inventoryChanged:false};
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const integer=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const text=(v:unknown,max:number):v is string=>typeof v==='string'&&v.length<=max&&[...v].every(c=>{const n=c.charCodeAt(0);return n>=32&&n!==127||n===9||n===10||n===13;});
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(v);
const iso=(v:unknown):v is string=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const kinds=['allocation_increase','allocation_reduce','stock_reconcile','price','publish','archive','content'];
const list=(v:unknown):v is string[]=>Array.isArray(v)&&v.length<=kinds.length&&v.every(k=>typeof k==='string'&&kinds.includes(k))&&new Set(v).size===v.length;
const equal=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const validValue=(v:unknown,unit:string)=>unit==='cents'||unit==='units'?integer(v):unit==='text'?text(v,30000):Array.isArray(v)&&v.length<=8&&v.every(item=>text(item,2048));
export function comparisonOwner(companyId:string,actorId:string,variantId:string){return `${companyId.toLowerCase()}:${actorId.toLowerCase()}:${variantId.toLowerCase()}`;}
export function readChannelComparison(value:unknown,expected:{companyId:string;actorId:string;variantId:string}):ChannelComparisonData{
 const bad=()=>{throw new Error('Kanal karşılaştırmasının firma, kullanıcı veya gözlem yanıtı doğrulanamadı. Yerel karşılaştırmayı yeniden okuyun.');};
 if(!record(value)||value.format!=='zn-channel-comparison-v1'||value.attribution!=='not-established'||value.providerContacted!==false||value.inventoryChanged!==false||value.freshnessSeconds!==60)return bad();
 if(!['companyId','actorId','productId','variantId'].every(key=>uuid(value[key]))||comparisonOwner(String(value.companyId),String(value.actorId),String(value.variantId))!==comparisonOwner(expected.companyId,expected.actorId,expected.variantId)||!iso(value.readAt)||!text(value.sku,300)||!text(value.barcode,300))return bad();
 const stock=value.inventory,pending=value.pending;
 if(!record(stock)||!['balance','reserved','safety','allocatedCapacity','awaitingOrders','websiteAvailable','trendyolTarget'].every(key=>integer(stock[key]))||typeof stock.suspended!=='boolean'||typeof stock.allocationShortfall!=='boolean'||!record(pending)||!integer(pending.count)||!list(pending.kinds)||pending.count<pending.kinds.length||(pending.count===0)!==(pending.kinds.length===0))return bad();
 const n=(key:string)=>stock[key] as number;
 if(stock.websiteAvailable!==(stock.suspended?0:Math.max(0,n('balance')-n('reserved')-n('safety')-n('allocatedCapacity')))||stock.trendyolTarget!==(stock.suspended?0:Math.max(0,n('allocatedCapacity')-n('awaitingOrders')))||stock.allocationShortfall!==(n('awaitingOrders')>n('allocatedCapacity')))return bad();
 if(!Array.isArray(value.fields)||value.fields.length!==comparisonFields.length)return bad();
 const readAt=Date.parse(value.readAt),pendingKinds=pending.kinds,fields:ChannelComparisonField[]=[];
 for(const [key,channel,label,unit,resolution] of comparisonFields){
  const source=value.fields.find((f:unknown)=>record(f)&&f.key===key);
  if(!record(source)||source.channel!==channel||source.owner!=='Inventory'||source.unit!==unit||source.resolution!==resolution||!validValue(source.target,unit)||(source.observed!==null&&!validValue(source.observed,unit))||!list(source.pendingKinds)||source.pendingKinds.some(k=>!pendingKinds.includes(k))||!['match','different','pending','unknown'].includes(String(source.state))||!['fresh','stale','missing','invalid'].includes(String(source.freshness)))return bad();
  const allowed=unit==='cents'?['price','publish','archive']:unit==='units'?['allocation_increase','allocation_reduce','stock_reconcile','publish','archive']:['publish','archive','content'];
  if(source.pendingKinds.some(k=>!allowed.includes(k))||source.pendingTarget!==null&&(!integer(source.pendingTarget)||key!=='trendyolQuantity'||!source.pendingKinds.includes('allocation_reduce')))return bad();
  if(source.observedAt!==null){
   if(!iso(source.observedAt)||Date.parse(source.observedAt)>readAt||source.ageSeconds!==Math.floor((readAt-Date.parse(source.observedAt))/1000)||source.freshness!==(readAt-Date.parse(source.observedAt)<=60000?'fresh':'stale'))return bad();
  }else if(source.ageSeconds!==null||!['missing','invalid'].includes(String(source.freshness)))return bad();
  let state='unknown',reason='not_observed';
  if(channel==='website'){
   reason='local_source_no_independent_observation';if(source.observed!==null||source.observedAt!==null||source.pendingKinds.length)return bad();
  }else if(source.pendingKinds.length){state='pending';reason='own_operation_pending';}
  else if(source.freshness==='invalid')reason='observation_time_invalid';
  else if(source.freshness==='stale')reason='observation_stale';
  else if(source.observed!==null&&source.freshness==='fresh'){
   if(equal(source.target,source.observed)){state='match';reason='fresh_observation_matches';}
   else if(unit==='images')reason='provider_image_representation_requires_review';
   else{state='different';reason='fresh_observation_differs_cause_unknown';}
  }
  if(source.state!==state||source.reason!==reason||key==='trendyolListPrice'&&source.observed!==null||key==='trendyolQuantity'&&source.target!==stock.trendyolTarget)return bad();
  fields.push({...source,label} as ChannelComparisonField);
 }
 return {...value,fields} as ChannelComparisonData;
}
export function effectiveComparisonState(field:ChannelComparisonField,now=Date.now()):ChannelComparisonField['state']{
 if(field.state==='pending')return 'pending';
 return field.observedAt&&now-Date.parse(field.observedAt)>60000?'unknown':field.state;
}
export function comparisonValue(value:Value|null,unit:ChannelComparisonField['unit']){
 if(value===null)return 'Gözlenmedi';
 if(unit==='cents'&&typeof value==='number')return new Intl.NumberFormat('tr-TR',{style:'currency',currency:'TRY'}).format(value/100);
 if(Array.isArray(value))return value.length?value.map((item,i)=>`${i+1}. ${item}`).join('\n'):'Fotoğraf yok';
 return value===''?'Boş':String(value);
}
