const record=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const text=(value:unknown,min:number,max:number)=>typeof value==='string'&&value.length>=min&&value.length<=max;
const integer=(value:unknown,min:number)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=min;
const optional=(value:Record<string,unknown>,name:string,type:'boolean'|'string')=>!Object.hasOwn(value,name)||typeof value[name]===type;
function variant(value:unknown){
  if(!record(value)||!uuid(value.id)||!text(value.sku,1,100)||!text(value.barcode,1,40)||!record(value.options)||
    Object.entries(value.options).some(([key,item])=>key.length>40||!text(item,0,100))||
    !integer(value.priceCents,1)||(value.priceCents as number)>100000000||
    !(value.listPriceCents===null||integer(value.listPriceCents,1)&&(value.listPriceCents as number)<=100000000)||
    ![0,1,10,20].includes(value.vatRate as number)||typeof value.origin!=='string'||!/^[A-Z]{2}$/.test(value.origin)||
    !integer(value.version,1)||!integer(value.balance,Number.MIN_SAFE_INTEGER)||
    !['reserved','safety','allocated','available'].every(name=>integer(value[name],0))||
    !optional(value,'suspended','boolean')||!optional(value,'trendyolStatus','string'))return false;
  for(const field of ['trendyolPriceCents','trendyolListPriceCents'])if(Object.hasOwn(value,field)&&(!integer(value[field],1)||(value[field] as number)>100000000))return false;
  if(typeof value.trendyolPriceCents==='number'&&typeof value.trendyolListPriceCents==='number'&&value.trendyolListPriceCents<value.trendyolPriceCents)return false;
  return true;
}

// create() replays its stored product ID, then returns get(id), a CURRENT DTO.
// Model code is immutable and unique. Mutable content, prices and stock must
// not be compared to the original request as if this were an immutable receipt.
export function productCreateOutcomeMatches(body:unknown,value:unknown){
  if(!record(body)||typeof body.modelCode!=='string'||!record(value)||!uuid(value.id)||
    !text(value.name,2,100)||!text(value.description,0,30000)||!text(value.brand,1,100)||!text(value.category,1,200)||
    !text(value.modelCode,1,40)||value.modelCode!==body.modelCode.trim()||
    !['draft','active','archived'].includes(value.status as string)||typeof value.websitePublished!=='boolean'||
    !optional(value,'trendyolDesired','boolean')||!integer(value.version,1)||
    !Array.isArray(value.images)||value.images.length>8||value.images.some(item=>!text(item,1,2048))||
    !Array.isArray(value.variants)||value.variants.length<1||value.variants.length>200||value.variants.some(item=>!variant(item)))return false;
  return new Set(value.variants.map(item=>(item.id as string).toLowerCase())).size===value.variants.length;
}
