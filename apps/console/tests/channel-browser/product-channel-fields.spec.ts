import { test, expect, type Page, type Route } from '@playwright/test';
import { channelEntries, channelVariants } from '../product-channel-fixture';
const section = (page: Page) => page.getByRole('region', { name: 'Yeni ürün Trendyol özellikleri' });
async function fixture(page: Page, options: { empty?: boolean; delay?: boolean; status?: number; raw?: boolean; partial?: boolean } = {}) {
  const state = { reads: 0, posts: [] as string[], delayed: [] as Route[], errors: [] as string[] };
  page.on('pageerror', failure => state.errors.push(failure.message));
  await page.route('**/api/**', route => {
    if (route.request().method() !== 'GET') { state.posts.push(route.request().method()); return route.abort(); }
    expect(new URL(route.request().url()).pathname).toBe('/api/sync/taxonomy'); state.reads++;
    if (options.delay) { state.delayed.push(route); return; }
    const entries = channelEntries(); if (options.partial) (entries.find(entry => entry.key === 'values:10:11:0')!.payload as { totalPages: number }).totalPages = 2;
    return route.fulfill({ status: options.status ?? 200, json: options.raw ? { items: [{ cache_key: 'trendyol:stage:private-seller:categories', payload: {}, refreshed_at: new Date().toISOString() }] } : { items: options.empty ? [] : entries } });
  }); return state;
}
async function load(page: Page) { await section(page).getByRole('button', { name: /Yerel sözlüğü.*oku/ }).click(); await expect(section(page).getByRole('checkbox', { name: 'Trendyol özelliklerini bu ürün kaydına ekle', exact: true })).toBeEnabled(); }
async function enable(page: Page) { await load(page); await section(page).getByRole('checkbox', { name: 'Trendyol özelliklerini bu ürün kaydına ekle', exact: true }).check(); await section(page).getByRole('combobox', { name: 'Trendyol alt kategorisi', exact: true }).selectOption('10'); await section(page).getByRole('combobox', { name: 'Trendyol markası', exact: true }).selectOption('200'); }
async function fillRows(page: Page) { await section(page).getByRole('combobox', { name: 'Beden', exact: true }).selectOption('111'); await section(page).getByRole('combobox', { name: 'Renk', exact: true }).selectOption('121'); await section(page).getByRole('combobox', { name: 'Özellik girilecek varyant', exact: true }).selectOption(channelVariants[1].key); await section(page).getByRole('combobox', { name: 'Beden', exact: true }).selectOption('112'); await section(page).getByRole('combobox', { name: 'Renk', exact: true }).selectOption('122'); }
async function proof(page: Page) { return JSON.parse((await page.getByTestId('validation').textContent())!); }
async function draft(page: Page) { return JSON.parse((await page.getByTestId('raw-draft').textContent())!); }

test('Inventory-only cold form sends no cache request; empty cache does not invent channel references', async ({ page }) => {
  const state = await fixture(page, { empty: true }); await page.goto('/'); await expect(section(page).getByText('Trendyol alanlarını eklemek için önce yerel sözlüğü okuyun.', { exact: false })).toBeVisible(); expect(state.reads).toBe(0); expect((await proof(page)).mappings).toEqual({});
  await section(page).getByRole('button', { name: /Yerel sözlüğü.*oku/ }).click(); await expect(section(page).getByText('Güncel kategori ve marka sözlüğü henüz hazır değil.')).toBeVisible(); await expect(section(page).getByRole('checkbox', { name: 'Trendyol özelliklerini bu ürün kaydına ekle', exact: true })).toBeDisabled(); expect((await proof(page)).mappings).toEqual({}); expect(state.posts).toEqual([]);
});
test('required dictionary fields and different per-variant choices produce only explicitly selected IDs', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await enable(page); await expect(section(page).getByText('Beden · Zorunlu', { exact: false })).toBeVisible(); expect((await proof(page)).mappings).toBeNull(); await fillRows(page);
  await expect.poll(async () => (await proof(page)).mappings).not.toBeNull(); const maps = (await proof(page)).mappings; expect(maps[channelVariants[0].key].attributes).toEqual([{ attributeId: 11, attributeValueId: 111 }, { attributeId: 12, attributeValueId: 121 }]); expect(maps[channelVariants[1].key].attributes).toEqual([{ attributeId: 11, attributeValueId: 112 }, { attributeId: 12, attributeValueId: 122 }]); expect(state.posts).toEqual([]); expect(state.errors).toEqual([]);
});
test('incomplete value pages remain a visible setup block without guessed dropdown IDs', async ({ page }) => {
  const state = await fixture(page, { partial: true }); await page.goto('/'); await enable(page); await expect(section(page).getByText('Beden değer sözlüğünün bütün sayfaları henüz hazır değil.', { exact: false })).toBeVisible(); await expect(section(page).getByRole('combobox', { name: 'Beden', exact: true })).toHaveCount(0); expect((await proof(page)).mappings).toBeNull(); expect(state.posts).toEqual([]);
});
test('category change requires confirmation before clearing old category attributes', async ({ page }) => {
  await fixture(page); await page.goto('/'); await enable(page); await fillRows(page); const before = await draft(page);
  page.once('dialog', prompt => prompt.dismiss()); await section(page).getByRole('combobox', { name: 'Trendyol alt kategorisi', exact: true }).selectOption('20'); expect((await draft(page)).categoryId).toBe(10); expect((await draft(page)).variants).toEqual(before.variants);
  page.once('dialog', prompt => prompt.accept()); await section(page).getByRole('combobox', { name: 'Trendyol alt kategorisi', exact: true }).selectOption('20'); await expect.poll(async () => (await proof(page)).mappings).not.toBeNull(); for (const row of Object.values((await proof(page)).mappings) as { attributes: unknown[] }[]) expect(row.attributes).toEqual([]);
});
test('a changed color invalidates only its row; explicit reset never copies another variant attributes', async ({ page }) => {
  await fixture(page); await page.goto('/'); await enable(page); await fillRows(page); const before = await draft(page); await page.evaluate(() => window.__channelHarness.changeVariant({ color: 'Yeni Mavi' })); await expect(section(page).getByText('Bu varyantın SKU, barkod, renk veya bedeni değişti', { exact: false })).toBeVisible(); expect((await proof(page)).mappings).toBeNull();
  page.once('dialog', prompt => prompt.accept()); await section(page).getByRole('button', { name: 'Bu varyantın özelliklerini yeniden incele', exact: true }).click(); const after = await draft(page); expect(after.variants[channelVariants[0].key]).toEqual(before.variants[channelVariants[0].key]); expect(after.variants[channelVariants[1].key].attributes).toEqual({}); expect((await proof(page)).mappings).toBeNull();
});
test('resumed raw mapping must be revalidated by fresh GET and dictionaries never enter draft storage', async ({ page }) => {
  const state = await fixture(page); await page.addInitScript(() => { window.__channelConfig = { resume: true }; }); await page.goto('/'); await expect.poll(async () => (await proof(page))?.mappings ?? null).not.toBeNull(); expect(state.reads).toBeGreaterThan(0); const raw = await draft(page); expect(Object.hasOwn(raw, 'entries')).toBe(false); expect(Object.hasOwn(raw, 'dictionary')).toBe(false); expect(Object.hasOwn(raw, 'payload')).toBe(false); expect(state.posts).toEqual([]);
});
test('malformed private-cache DTO is rejected and a failed read never destroys raw input', async ({ page }) => {
  const state = await fixture(page, { raw: true }); await page.addInitScript(() => { window.__channelConfig = { resume: true }; }); await page.goto('/'); await expect(section(page).getByRole('alert')).toContainText('Yerel Trendyol sözlükleri okunamadı'); expect((await proof(page)).mappings).toBeNull(); expect((await draft(page)).variants[channelVariants[0].key].attributes[11].values).toEqual([111]); expect(state.posts).toEqual([]);
});
test('ownership loss fences a late dictionary response without further draft callbacks', async ({ page }) => {
  const state = await fixture(page, { delay: true }); await page.goto('/'); await section(page).getByRole('button', { name: /Yerel sözlüğü.*oku/ }).click(); await expect.poll(() => state.delayed.length).toBe(1); await page.evaluate(() => window.__channelHarness.expire()); await expect(section(page)).toContainText('güncel oturumdan yeniden açılmalı'); await state.delayed[0].fulfill({ json: { items: channelEntries() } }).catch(() => {}); await expect(section(page).getByRole('combobox')).toHaveCount(0); expect(state.posts).toEqual([]); expect(state.errors).toEqual([]);
});

test('dictionary expiry invalidates transient parent proof even when the raw draft and variant key are unchanged', async ({ page }) => {
  await fixture(page); await page.addInitScript(() => { window.__channelConfig = { resume: true }; }); await page.goto('/'); await expect.poll(async () => (await proof(page))?.mappings ?? null).not.toBeNull(); const before = await proof(page);
  await page.clock.setFixedTime(new Date(Date.now() + 8 * 86400000)); await page.evaluate(() => window.__channelHarness.changeVariant({})); await expect.poll(async () => (await proof(page))?.mappings ?? null).toBeNull(); expect((await proof(page)).key).toBe(before.key); await expect(section(page).getByText('Güncel kategori ve marka sözlüğü henüz hazır değil.')).toBeVisible();
});
