export const categoryRules=[{categoryId:12,colorAttributeId:47,sizeAttributeId:293}];
/** All identifiers and observations are synthetic; no remote request is made. */
export function approvedPage() {
  return {content:[{contentId:101,productMainId:'990338',title:'Sentetik gömlek',description:'Sentetik ürün',
    brand:{id:8,name:'Fixture'},category:{id:12,name:'Gömlek'},attributes:[{attributeId:47,attributeValue:'Beyaz'}],
    lastModifiedBy:'private-operator@example.invalid',apiSecret:'synthetic-field-not-retained',
    variants:[{variantId:201,supplierId:123,barcode:'000Opaque-AbC',stockCode:'MiXeD-SKU',attributes:[{attributeId:293,attributeValue:'M'}],
      stock:{quantity:0},price:{salePrice:220,listPrice:250,priceSeenByCustomer:199},origin:'TR',vatRate:10},
      {variantId:202,supplierId:123,barcode:'000Opaque-AbD',stockCode:'MiXeD-SKU-L',attributes:[{attributeId:293,attributeValue:'L'}],
      stock:{},price:{salePrice:220,listPrice:250,priceSeenByCustomer:199},origin:'TR',vatRate:10}]}]};
}
