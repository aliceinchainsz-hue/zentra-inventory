export type CategoryNode = { id: number; name: string; subCategories: CategoryNode[] };
export type Choice = { id: number; name: string };
export type CategoryAttribute = {
  attribute: { id: number; name: string };
  required: boolean; allowCustom: boolean; allowMultipleAttributeValues: boolean; slicer?: boolean; varianter?: boolean;
};
export type ProductAttribute = { attributeId: number; attributeValueId?: number; attributeValueIds?: number[]; customAttributeValue?: string };
export type Mapping = { categoryId?: number; brandId?: number; attributes?: ProductAttribute[]; dimensionalWeight?: number };
export type TaxonomyEntry = { key: string; payload: unknown; refreshedAt: string };
export type AttributeDraft = { mode: 'list' | 'custom'; values: number[]; custom: string };

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
export function categoryChoices(payload: unknown): Choice[] {
  const nodes = record(payload).categories;
  if (!Array.isArray(nodes)) return [];
  const result: Choice[] = [];
  function visit(values: unknown[], parents: string[], depth: number) {
    if (depth > 20) return;
    for (const value of values) {
      const item = record(value);
      if (!Number.isSafeInteger(item.id) || typeof item.name !== 'string' || !Array.isArray(item.subCategories)) continue;
      const path = [...parents, item.name];
      if (item.subCategories.length === 0) result.push({ id: Number(item.id), name: path.join(' › ') });
      else visit(item.subCategories, path, depth + 1);
    }
  }
  visit(nodes, [], 0); return result;
}
export function brandChoices(payload: unknown): Choice[] {
  const brands = record(payload).brands;
  if (!Array.isArray(brands)) return [];
  return brands.flatMap(value => { const item = record(value); return Number.isSafeInteger(item.id) && typeof item.name === 'string' ? [{ id: Number(item.id), name: item.name }] : []; });
}
export function categoryAttributes(payload: unknown): CategoryAttribute[] | null {
  const attributes = record(payload).categoryAttributes;
  if (!Array.isArray(attributes)) return null;
  if (!attributes.every(value => { const item = record(value); const attribute = record(item.attribute); return Number.isSafeInteger(attribute.id) && typeof attribute.name === 'string' && typeof item.required === 'boolean' && typeof item.allowCustom === 'boolean' && typeof item.allowMultipleAttributeValues === 'boolean'; })) return null;
  return attributes as CategoryAttribute[];
}
export function attributeChoices(payload: unknown): Choice[] | null {
  const content = record(payload).content;
  if (!Array.isArray(content)) return null;
  return content.flatMap(value => { const item = record(value); return Number.isSafeInteger(item.attributeValueId) && typeof item.attributeValue === 'string' ? [{ id: Number(item.attributeValueId), name: item.attributeValue }] : []; });
}
export function pagedChoices(entries: TaxonomyEntry[], prefix: string, kind: 'brands' | 'values'): { choices: Choice[] | null; nextPage: number | null; refreshedAt?: string } {
  const parse = kind === 'brands' ? brandChoices : attributeChoices;
  const single = entries.find(entry => entry.key === prefix);
  if (single) return { choices: parse(single.payload), nextPage: null, refreshedAt: single.refreshedAt };
  const pages = entries.filter(entry => entry.key.startsWith(`${prefix}:`) && /^\d+$/.test(entry.key.slice(prefix.length + 1)));
  if (!pages.length) return { choices: null, nextPage: 0 };
  let nextPage: number | null = 0;
  const choices = new Map<number, Choice>();
  let refreshedAt: string | undefined;
  while (nextPage !== null) {
    const page = pages.find(entry => entry.key === `${prefix}:${nextPage}`);
    if (!page) break;
    const parsed = parse(page.payload);
    if (parsed === null) break;
    for (const choice of parsed) choices.set(choice.id, choice);
    refreshedAt = page.refreshedAt;
    const payload = record(page.payload);
    if (kind === 'values' && typeof payload.totalPages === 'number') nextPage = nextPage + 1 < payload.totalPages ? nextPage + 1 : null;
    else nextPage = parsed.length < (typeof payload.size === 'number' ? payload.size : 1000) ? null : nextPage + 1;
  }
  return { choices: choices.size || nextPage !== 0 ? [...choices.values()] : null, nextPage, refreshedAt };
}
export function draftsFromMapping(attributes: ProductAttribute[] = []): Record<number, AttributeDraft> {
  return Object.fromEntries(attributes.map(attribute => [attribute.attributeId, { mode: attribute.customAttributeValue !== undefined ? 'custom' : 'list', values: attribute.attributeValueIds ?? (attribute.attributeValueId ? [attribute.attributeValueId] : []), custom: attribute.customAttributeValue ?? '' }]));
}
export function buildMappingAttributes(schema: CategoryAttribute[], drafts: Record<number, AttributeDraft>, values: Record<number, Choice[] | null>): ProductAttribute[] {
  const result: ProductAttribute[] = [];
  for (const definition of schema) {
    const id = definition.attribute.id; const draft = drafts[id]; const name = definition.attribute.name;
    const hasValue = draft?.mode === 'custom' ? !!draft.custom.trim() : !!draft?.values.length;
    if (!hasValue) { if (definition.required) throw new Error(`${name} zorunludur.`); continue; }
    if (draft.mode === 'custom') {
      if (!definition.allowCustom) throw new Error(`${name} için serbest değer desteklenmiyor.`);
      result.push({ attributeId: id, customAttributeValue: draft.custom.trim() });
    } else {
      if (!values[id]) throw new Error(`${name} değer sözlüğü önce yüklenmelidir.`);
      if (draft.values.some(value => !values[id]!.some(choice => choice.id === value))) throw new Error(`${name} için seçilen değer güncel sözlükte bulunamadı.`);
      if (draft.values.length > 1 && !definition.allowMultipleAttributeValues) throw new Error(`${name} tek değer kabul eder.`);
      if (new Set(draft.values).size !== draft.values.length) throw new Error(`${name} tekrar eden değer içeriyor.`);
      result.push({ attributeId: id, ...(definition.allowMultipleAttributeValues ? { attributeValueIds: draft.values } : { attributeValueId: draft.values[0] }) });
    }
  }
  return result;
}

// A positive exact-name result covers that ID only, never the rest of a partial brand list.
export function selectableBrandPages(entries:TaxonomyEntry[]) {
 const pages=pagedChoices(entries,'brands','brands'), exact:Choice[]=[];
 for(const entry of entries){if(!entry.key.startsWith('brand-name:'))continue;const rows=brandChoices(entry.payload);if(rows.length===1&&rows[0].id>0&&rows[0].name&&entry.key==='brand-name:'+encodeURIComponent(rows[0].name))exact.push(rows[0]);}
 // Inspect raw pages before pagedChoices de-duplicates by ID. A conflicting page must hide both entries.
 const names=new Map<number,string>(),ids=new Map<string,number>(),badIds=new Set<number>(),badNames=new Set<string>();
 function remember(row:Choice){const name=names.get(row.id),id=ids.get(row.name);if(name!==undefined&&name!==row.name)badIds.add(row.id);if(id!==undefined&&id!==row.id)badNames.add(row.name);names.set(row.id,row.name);ids.set(row.name,row.id);}
 for(const entry of entries)if(/^brands(?::[0-9]+)?$/.test(entry.key))for(const row of brandChoices(entry.payload))remember(row);
 for(const hit of exact)remember(hit);
 const options=new Map<number,Choice>();for(const row of [...(pages.choices??[]),...exact])if(!badIds.has(row.id)&&!badNames.has(row.name))options.set(row.id,row);
 return {...pages,choices:options.size?[...options.values()]:pages.choices===null?null:[],exactIds:exact.filter(row=>options.has(row.id)).map(row=>row.id)};
}
