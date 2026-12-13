import { TrendyolValidationError } from './types.js';
export interface BrandIdentity { id: number; name: string }
function invalid(code: string): never {
  throw new TrendyolValidationError([{field:'brandId',code,message:'Inventory markası ve seçilen resmî Trendyol marka adı/kimliği tekil olarak doğrulanamadı. Tam marka adıyla arayın; ürün gönderilmedi.'}]);
}
// Exact provider queries are never folded. This comparison only checks that an
// already selected numeric ID and its official label agree with the local display label.
// A deployment may review and configure display aliases (local label -> exact official
// ID + name) via TRENDYOL_BRAND_ALIASES (JSON array). Aliases never supply an ID: the
// selected ID must already exist in the seller cache and be rechecked by exact provider lookup.
export interface BrandAlias { localName: string; officialId: number; officialName: string }
export function parseBrandAliases(raw: string | undefined): BrandAlias[] {
  if (raw === undefined || raw.trim() === '') return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('TRENDYOL_BRAND_ALIASES_INVALID'); }
  if (!Array.isArray(parsed)) throw new Error('TRENDYOL_BRAND_ALIASES_INVALID');
  return parsed.map((row) => {
    if (!row || typeof row !== 'object' || !validBrandName((row as BrandAlias).localName) || !validBrandName((row as BrandAlias).officialName)
      || !Number.isSafeInteger((row as BrandAlias).officialId) || (row as BrandAlias).officialId <= 0) throw new Error('TRENDYOL_BRAND_ALIASES_INVALID');
    const { localName, officialId, officialName } = row as BrandAlias;
    return Object.freeze({ localName, officialId, officialName });
  });
}
let configuredAliases: readonly BrandAlias[] | undefined;
/** Reviewed aliases; defaults to TRENDYOL_BRAND_ALIASES (empty when unset). */
export function brandAliases(): readonly BrandAlias[] { return configuredAliases ??= Object.freeze(parseBrandAliases(process.env.TRENDYOL_BRAND_ALIASES)); }
/** Override the reviewed alias list (tests or embedding hosts). Pass undefined to re-read the environment. */
export function configureBrandAliases(aliases: readonly BrandAlias[] | undefined): void { configuredAliases = aliases === undefined ? undefined : Object.freeze(parseBrandAliases(JSON.stringify(aliases))); }
const labelMatches=(local:string, official:BrandIdentity, aliases:readonly BrandAlias[]=brandAliases())=>local.normalize('NFC')===official.name.normalize('NFC')
  || aliases.some(alias=>alias.localName===local && alias.officialId===official.id && alias.officialName===official.name);
export const validBrandName = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 150 && s === s.trim() && !/[\u0000-\u001f\u007f]/u.test(s);
export function exactBrandResponse(raw:unknown, query:string): BrandIdentity[] {
  if (!validBrandName(query) || !Array.isArray(raw)) invalid('INVALID_BRAND_RESPONSE');
  const rows:BrandIdentity[]=[];
  for (const row of raw) {
    if (!row || !Number.isSafeInteger(row.id) || row.id <= 0 || !validBrandName(row.name)) invalid('INVALID_BRAND_RESPONSE');
    rows.push({id:row.id,name:row.name});
  }
  const exact=rows.filter(row=>row.name===query);
  if(exact.length!==1 || rows.some(row=>row.id===exact[0].id && row.name!==query)) invalid('BRAND_EXACT_MATCH_REQUIRED');
  return exact;
}
export function selectedBrand(local:string,ids:readonly unknown[],known:readonly BrandIdentity[]|undefined):BrandIdentity {
  if(!validBrandName(local)||!ids.length||!Number.isSafeInteger(ids[0])||Number(ids[0])<=0||ids.some(id=>id!==ids[0]))invalid('BRAND_IDENTITY_MISMATCH');
  const byId=(known??[]).filter(row=>row.id===ids[0]);
  const names=new Set(byId.map(row=>row.name));
  if(names.size!==1||!validBrandName(byId[0]?.name)||!labelMatches(local,byId[0]))invalid('BRAND_IDENTITY_MISMATCH');
  if((known??[]).some(row=>row.id!==ids[0] && validBrandName(row.name) && (labelMatches(local,row)||row.name===byId[0].name)))invalid('AMBIGUOUS_BRAND');
  return {id:byId[0].id,name:byId[0].name};
}
export async function confirmCurrentBrand(client:{getBrandByName(name:string):Promise<BrandIdentity>},brand:BrandIdentity){
  const fresh=await client.getBrandByName(brand.name);
  if(fresh.id!==brand.id||fresh.name!==brand.name)invalid('BRAND_IDENTITY_CHANGED');
}
