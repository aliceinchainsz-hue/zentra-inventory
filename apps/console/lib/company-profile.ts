export const INVENTORY_PRODUCT_NAME = 'Zentra Inventory';
export type CompanyProfile = { id: string; slug: string; displayName: string; accountKind: 'owner-free';managedNewProducts?:boolean };
export function companyProfile(value: unknown): CompanyProfile {
  const reply = value as { productName?: unknown; company?: Partial<CompanyProfile>;features?:{managedNewProducts?:unknown} } | null;
  const company = reply?.company;
  if (reply?.productName !== INVENTORY_PRODUCT_NAME || !company
      || typeof company.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(company.id)
      || typeof company.slug !== 'string' || !company.slug || typeof company.displayName !== 'string' || !company.displayName.trim()
      || company.accountKind !== 'owner-free') throw new Error('Firma bilgisi doğrulanamadı.');
  if(reply.features?.managedNewProducts!==undefined&&typeof reply.features.managedNewProducts!=='boolean')throw new Error('Ürün çalışma kapsamı doğrulanamadı.');
  return { id: company.id, slug: company.slug, displayName: company.displayName, accountKind: company.accountKind,...(reply.features?.managedNewProducts===true?{managedNewProducts:true}:{}) };
}
