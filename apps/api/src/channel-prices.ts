export function trendyolWirePrices(variant:Record<string,unknown>){
 const sale=variant.trendyol_price_cents??variant.price_cents,list=variant.trendyol_list_price_cents??variant.list_price_cents;
 if(typeof sale!=='number'||typeof list!=='number'||!Number.isSafeInteger(sale)||!Number.isSafeInteger(list)||sale<=0||sale>100_000_000||list<sale||list>100_000_000)throw new Error('INVALID_CHANNEL_PRICES');
 return {salePrice:sale/100,listPrice:list/100};
}
