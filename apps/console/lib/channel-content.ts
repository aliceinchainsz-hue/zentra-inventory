export type ChannelContent={title?:string;description?:string;images?:string[]};
export type ChannelContentIntent={version:number;channel:'website'|'trendyol';content:ChannelContent};
export type ChannelContentPending={key:string;intent:ChannelContentIntent};
const uuid=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const record=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
export function channelContentStorageKey(companyId:string,actorId:string,productId:string){if(![companyId,actorId,productId].every(uuid))throw new Error('Kanal içeriğinin firma, kullanıcı veya ürün kapsamı doğrulanamadı.');return `zentra.channel-content.pending.v1:${companyId.toLowerCase()}:${actorId.toLowerCase()}:${productId.toLowerCase()}`;}
export function validChannelContentIntent(value:unknown):value is ChannelContentIntent{
 if(!record(value)||Object.keys(value).sort().join(',')!=='channel,content,version'||!Number.isSafeInteger(value.version)||(value.version as number)<1||!['website','trendyol'].includes(value.channel as string)||!record(value.content)||Object.keys(value.content).some(k=>!['title','description','images'].includes(k)))return false;
 const content=value.content;if(content.title!==undefined&&(typeof content.title!=='string'||content.title.trim().length<2||content.title.length>100))return false;if(content.description!==undefined&&(typeof content.description!=='string'||content.description.length>30000))return false;
 return content.images===undefined||(Array.isArray(content.images)&&content.images.length>0&&content.images.length<=8&&content.images.every(image=>{if(typeof image!=='string'||image.length>2048)return false;if(/^\/images\/[a-zA-Z0-9._-]+$/.test(image)&&!image.includes('..'))return true;try{const u=new URL(image);return u.protocol==='https:'&&!u.username&&!u.password;}catch{return false;}}));
}
export function buildChannelContentIntent(version:number,channel:'website'|'trendyol',title:string,description:string,addresses:string):ChannelContentIntent{
 const images=addresses.split('\n').map(v=>v.trim()).filter(Boolean),content={...(title.trim()?{title:title.trim()}:{}),...(description?{description}:{}),...(images.length?{images}:{})},intent={version,channel,content};
 if(!validChannelContentIntent(intent)||new Set(images).size!==images.length)throw new Error('Başlık, açıklama veya fotoğraf adreslerini kontrol edin. En fazla sekiz farklı HTTPS ya da yerel fotoğraf adresi kullanılabilir.');return intent;
}
export function readChannelContentPending(key:string,storage:Storage=sessionStorage):ChannelContentPending|null{
 const raw=storage.getItem(key);if(!raw)return null;if(raw.length>70000)throw new Error('Korunan kanal içeriği boyut sınırını aşıyor.');let value:unknown;try{value=JSON.parse(raw);}catch{throw new Error('Korunan kanal içeriği okunamadı.');}
 if(!record(value)||Object.keys(value).sort().join(',')!=='intent,key'||!uuid(value.key)||!validChannelContentIntent(value.intent))throw new Error('Korunan kanal içeriğinin alanları doğrulanamadı.');return value as ChannelContentPending;
}
export function readChannelContentResult(value:unknown,pending:ChannelContentPending,owner:{companyId:string;actorId:string;productId:string}){
 if(!record(value)||value.ok!==true||value.companyId!==owner.companyId||value.actorId!==owner.actorId||value.productId!==owner.productId||value.idempotencyKey!==pending.key||value.channel!==pending.intent.channel||!Number.isSafeInteger(value.version)||(value.version as number)<=pending.intent.version||value.providerContacted!==false||typeof value.publicationRequired!=='boolean')throw new Error('Kanal içeriği sonucu doğrulanamadı. Aynı işlem anahtarı korunuyor.');return value as {ok:true;version:number;channel:'website'|'trendyol';providerContacted:false;publicationRequired:boolean};
}
