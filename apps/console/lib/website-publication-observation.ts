import {observationTime,type ChannelReadState} from './channel-observation.ts';
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(v);
const integer=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const text=(v:unknown,max=200):v is string=>typeof v==='string'&&v.length<=max;
const time=(v:unknown,now:number):v is string=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v&&Date.parse(v)<=now+5000;
type Tone='neutral'|'warning'|'success';
export type WebsiteBadge={text:string;tone:Tone;capturedAt?:string;revision?:number;age?:string};
const states={local_only:'Yalnız yerel site kataloğunda',unconfigured:'Genel site bağlantısı doğrulanmadı',pending:'Site aktarımı bekliyor',unknown:'Site aktarımı sonucu belirsiz',failed:'Site aktarımı başarısız',published:'Site kopyasında onaylı',stale:'Site kopyası eski',removal_pending:'Siteden kaldırma bekliyor',not_selected:'Siteye seçili değil'};
export function publicSiteProductBadge(value:unknown,expected:{productId:string;companyId:string;localSelected:boolean},now=Date.now()):WebsiteBadge{
 const unknown=():WebsiteBadge=>({text:'Genel site durumu doğrulanmadı',tone:'warning'});
 if(!record(value)||value.productId!==expected.productId||value.companyId!==expected.companyId||!uuid(value.productId)||!uuid(value.companyId)||value.localSelected!==expected.localSelected||typeof value.state!=='string'||!Object.hasOwn(states,value.state)||value.providerContacted!==false||value.freshnessSeconds!==300||!time(value.readAt,now)||!text(value.reason))return unknown();
 const ack=value.lastAcknowledged,intent=value.latestIntent;
 if(intent!==null&&(!record(intent)||!uuid(intent.jobId)||!integer(intent.revision)||intent.revision===0||!text(intent.state,50)||!time(intent.createdAt,now)||!time(intent.updatedAt,now)))return unknown();
 if(ack!==null&&(!record(ack)||!uuid(ack.jobId)||!uuid(ack.publicationId)||!integer(ack.revision)||ack.revision===0||!time(ack.capturedAt,now)||!time(ack.acknowledgedAt,now)||Date.parse(ack.acknowledgedAt)<Date.parse(ack.capturedAt)||!integer(ack.ageSeconds)||typeof ack.includesProduct!=='boolean'))return unknown();
 let state=value.state as keyof typeof states;
 if(state==='published'){
  if(!expected.localSelected||!record(ack)||ack.includesProduct!==true||record(intent)&&(intent.revision as number)>(ack.revision as number))return unknown();
  const age=now-Date.parse(ack.capturedAt as string);if(age<0||age>300000)state='stale';
 }
 const capture=record(ack)?observationTime(ack.capturedAt,now):null;
 const label=state==='unknown'&&value.reason==='RECOVERY_MODE'?'Kurtarma sonrası site yayını doğrulanmadı':state==='unknown'&&value.reason==='RECOVERY_MODE_UNVERIFIED'?'Site kurtarma durumu doğrulanmadı':states[state];
 return {text:label,tone:state==='published'?'success':['local_only','not_selected'].includes(state)?'neutral':'warning',...(record(ack)&&capture?.known?{capturedAt:ack.capturedAt as string,revision:ack.revision as number,age:capture.label}:{})};
}
export type WebsiteReadiness={configurationPresent:boolean;configured:boolean;authorityAllowed:boolean;publishingAllowed:boolean;reason:string|null;providerContacted:false;recoveryMode:boolean;closedPreview:boolean;pendingCount:number;freshnessSeconds:300;stockFresh:boolean;counts:Record<string,number>;lastSuccess:{jobId:string;revision:number;digest:string;capturedAt:string;acknowledgedAt:string;ageSeconds:number|null}|null;attention:{jobId:string;revision:number;state:string;reason:string|null}|null};
export function readWebsiteReadiness(value:unknown,now=Date.now()):WebsiteReadiness|null{
 if(!record(value)||['configurationPresent','configured','authorityAllowed','publishingAllowed','recoveryMode','closedPreview','stockFresh'].some(key=>typeof value[key]!=='boolean')||value.providerContacted!==false||value.freshnessSeconds!==300||!integer(value.pendingCount)||value.reason!==null&&!text(value.reason)||!record(value.counts)||Object.keys(value.counts).length>40||Object.entries(value.counts).some(([key,count])=>!text(key,50)||!integer(count)))return null;
 if(value.publishingAllowed!==(value.configured&&value.authorityAllowed&&!value.recoveryMode&&!value.closedPreview))return null;
 const last=value.lastSuccess,attention=value.attention;
 if(last!==null&&(!record(last)||!uuid(last.jobId)||!integer(last.revision)||last.revision===0||typeof last.digest!=='string'||!/^[a-f\d]{64}$/.test(last.digest)||!time(last.capturedAt,now)||!time(last.acknowledgedAt,now)||Date.parse(last.acknowledgedAt)<Date.parse(last.capturedAt)||last.ageSeconds!==null&&!integer(last.ageSeconds)))return null;
 if(attention!==null&&(!record(attention)||!uuid(attention.jobId)||!integer(attention.revision)||attention.revision===0||!['blocked','failed','unknown','manual_review'].includes(String(attention.state))||attention.reason!==null&&!text(attention.reason)))return null;
 return value as WebsiteReadiness;
}
export function websitePublicationObservation(value:unknown,state:ChannelReadState,acceptedAt:unknown,now=Date.now()):{badge:WebsiteBadge;readiness:WebsiteReadiness|null;captureFresh:boolean}{
 const fallback=(text:string)=>({badge:{text,tone:'warning' as const},readiness:null,captureFresh:false});
 if(state==='reading')return fallback('Site yayın durumu okunuyor…');if(state==='failed')return fallback('Site yayın durumu okunamadı; önceki bilgi güncel sayılmaz');
 const read=observationTime(acceptedAt,now);if(state!=='ready'||!read.known)return fallback('Site yayın durumu henüz doğrulanmadı');if(!read.fresh)return fallback('Site yayın bilgisi eskidi; yeniden okuyun');
 const readiness=readWebsiteReadiness(value,now);if(!readiness)return fallback('Site yayın durumu doğrulanamadı');
 const last=readiness.lastSuccess,age=last?now-Date.parse(last.capturedAt):NaN,attentionCurrent=!!readiness.attention&&(!last||readiness.attention.revision>last.revision),captureFresh=!!last&&age>=0&&age<=300000&&readiness.pendingCount===0&&readiness.stockFresh&&readiness.publishingAllowed&&!attentionCurrent;
 let text:string,tone:Tone='warning';
 if(!readiness.configured)text='Genel site yayın bağlantısı doğrulanmadı';else if(readiness.recoveryMode)text='Kurtarma modu: yeni site aktarımı kapalı';else if(readiness.closedPreview)text='Kapalı önizleme: yeni site aktarımı kapalı';else if(!readiness.authorityAllowed)text='Yeni site aktarım yetkisi doğrulanmadı';else if(attentionCurrent&&readiness.attention?.state==='unknown')text='Site aktarımının sonucu belirsiz';else if(attentionCurrent)text='Site aktarımı inceleme gerektiriyor';else if(readiness.pendingCount>0)text='Site aktarımı bekliyor';else if(captureFresh){text='Son onaylı site kopyasının yakalama zamanı güncel';tone='success';}else text=last?'Site kopyası eski veya stok güncelliği doğrulanmadı':'Onaylanmış genel site kopyası henüz yok';
 return {badge:{text,tone},readiness,captureFresh};
}
export function websitePublicationReason(value:unknown){
 const messages:Record<string,string>={WEBSITE_PUBLICATION_UNCONFIGURED:'Genel site yayın bağlantısı yapılandırılmamış.',WEBSITE_PUBLICATION_BINDING_INVALID:'Firma ile genel site bağlantısı doğrulanamadı.',WEBSITE_CLOSED_PREVIEW:'Kapalı önizlemede yeni genel site aktarımı kapalı.',WEBSITE_RECOVERY_MODE:'Kurtarma tamamlanana kadar yeni site aktarımı kapalı.',WEBSITE_PUBLISH_AUTHORITY_REQUIRED:'Yayın yetkisi olan yönetici doğrulanamadı.',WEBSITE_LOCAL_MEDIA_UNAVAILABLE:'Yerel fotoğraf dosyası bulunamadı veya okunamadı.',WEBSITE_LOCAL_MEDIA_HASH_MISMATCH:'Fotoğrafın beklenen içeriği değişmiş; yeniden inceleme gerekiyor.',WEBSITE_ACK_MISMATCH:'Genel site onayı beklenen kopyayla eşleşmedi.',WEBSITE_REVIEW_REQUIRED:'Yayın işlemi kaydının ayrıca incelenmesi gerekiyor.'};
 return typeof value==='string'&&Object.hasOwn(messages,value)?messages[value]:'Yayın işlemi kaydının ayrıca incelenmesi gerekiyor.';
}
