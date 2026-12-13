export type ChannelReadState='idle'|'reading'|'failed'|'ready';
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
export function observationTime(value:unknown,now=Date.now()){
 const time=typeof value==='string'?Date.parse(value):NaN;if(!Number.isFinite(time)||time>now+5000)return {known:false,fresh:false,label:'Doğrulanmış zaman yok'};
 const seconds=Math.max(0,Math.floor((now-time)/1000)),age=seconds<60?`${seconds} saniye önce`:seconds<3600?`${Math.floor(seconds/60)} dakika önce`:seconds<86400?`${Math.floor(seconds/3600)} saat önce`:`${Math.floor(seconds/86400)} gün önce`;
 return {known:true,fresh:seconds<=60,label:age,time:new Date(time).toISOString()};
}
export function channelStatusBadge(value:unknown,state:ChannelReadState,acceptedAt:unknown,now=Date.now()):{tone:'neutral'|'warning'|'success';text:string}{
 if(state==='reading')return {tone:'neutral',text:'Kanal durumu okunuyor…'};
 if(state==='failed')return {tone:'warning',text:'Kanal durumu okunamadı · Son bilgi güncel sayılmaz'};
 if(state!=='ready'||!record(value)||!observationTime(acceptedAt,now).known)return {tone:'neutral',text:'Kanal durumu henüz doğrulanmadı'};
 if(!observationTime(acceptedAt,now).fresh)return {tone:'warning',text:'Kanal durumu eskidi · Yenileyerek doğrulayın'};
 const order=record(value.orderImport)?value.orderImport:null,orders=typeof order?.enabled==='boolean'?order.enabled:typeof value.ordersEnabled==='boolean'?value.ordersEnabled:undefined;
 const environment=value.environment==='production'?'Canlı ortam':value.environment==='stage'?'Test ortamı':'Ortam doğrulanmadı';
 if(value.paused===true)return {tone:'warning',text:`Yayın kuyruğu duraklatıldı${orders===true?' · Sipariş alımı açık':''}`};
 if(value.writesEnabled===true)return {tone:'warning',text:`${environment} · Ürün/stok yazma izni açık${orders===true?' · Sipariş alımı açık':''}`};
 if(orders===true)return {tone:'warning',text:`${environment} · Sipariş alımı açık · Ürün yazma ${value.writesEnabled===false?'kapalı':'bilinmiyor'}`};
 if(value.configured===false||value.credentialsConfigured===false||value.mode==='not_connected')return {tone:'neutral',text:'Trendyol kimliği tanımlı değil'};
 if(value.accountBound===false||value.mode==='blocked')return {tone:'warning',text:'Trendyol hesap bağı doğrulanmadı'};
 if(value.writesEnabled===false)return {tone:'neutral',text:`Trendyol dış yazma kapalı · Sipariş alımı ${orders===false?'kapalı':'bilinmiyor'}`};
 return {tone:'warning',text:'Kanal izin durumu doğrulanamadı'};
}
