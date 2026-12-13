export const platformPriceNames=['websitePriceCents','websiteListPriceCents','trendyolPriceCents','trendyolListPriceCents'] as const;
export type PlatformPriceIntent=Record<typeof platformPriceNames[number],number>;
export type PlatformPriceSnapshot=PlatformPriceIntent&{version:number;productVersion:number};
export type PlatformPriceReceipt={ok:true;actorId:string;variantId:string;productId:string;idempotencyKey:string;changed:boolean;before:PlatformPriceSnapshot;after:PlatformPriceSnapshot};
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const integer=(v:unknown,max:number):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0&&v<=max;
function snapshot(v:unknown):v is PlatformPriceSnapshot{return record(v)&&Object.keys(v).length===6&&platformPriceNames.every(name=>integer(v[name],100_000_000))&&integer(v.version,2_147_483_647)&&integer(v.productVersion,2_147_483_647)&&(v.websiteListPriceCents as number)>=(v.websitePriceCents as number)&&(v.trendyolListPriceCents as number)>=(v.trendyolPriceCents as number);}
export function readPlatformReceipt(value:unknown,actor:string,variant:string,product:string,key:string):PlatformPriceReceipt{
 if(!record(value)||value.ok!==true||value.actorId!==actor||value.variantId!==variant||value.productId!==product||value.idempotencyKey!==key||typeof value.changed!=='boolean'||!snapshot(value.before)||!snapshot(value.after))throw new Error('Fiyat makbuzu doğrulanamadı; korunan anahtar silinmedi.');
 const before=value.before,after=value.after;
 if(after.version!==before.version+(value.changed?1:0)||after.productVersion!==before.productVersion+(value.changed?1:0)||value.changed!==platformPriceNames.some(name=>before[name]!==after[name]))throw new Error('Fiyat sürümleri doğrulanamadı; korunan anahtar silinmedi.');
 return value as PlatformPriceReceipt;
}
export function platformPriceIntent(value:PlatformPriceSnapshot):PlatformPriceIntent{return Object.fromEntries(platformPriceNames.map(name=>[name,value[name]])) as PlatformPriceIntent;}
