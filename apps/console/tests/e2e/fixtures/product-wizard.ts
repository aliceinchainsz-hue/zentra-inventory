import { expect, type Page } from '@playwright/test';
export const productWizard = (page: Page) => page.getByRole('dialog', { name: 'Yeni ürün', exact: true });
export async function wizardStep(page: Page, target: number) {
  const form = productWizard(page), buttons = form.getByRole('navigation', { name: 'Yeni ürün adımları' }).getByRole('button');
  const current = await buttons.evaluateAll(items => items.findIndex(item => item.getAttribute('aria-current') === 'step'));
  if (current > target) await buttons.nth(target).click();
  else for (let step = current; step < target; step++) await form.getByRole('button', { name: 'Devam et', exact: true }).click();
  await expect(buttons.nth(target)).toHaveAttribute('aria-current', 'step');
}
export async function fillProductWizard(page: Page, value: { name: string; modelCode: string; sku: string; barcode: string; brand?: string; category?: string; stock?: string; price?: string }) {
  const form = productWizard(page); await wizardStep(page, 0);
  await form.getByLabel('Ürün adı *', { exact: true }).fill(value.name); await form.getByLabel('Marka *', { exact: true }).fill(value.brand || 'ZN');
  await form.getByLabel('Merkezi kategori *', { exact: true }).fill(value.category || 'Test'); await form.getByLabel('Model kodu *', { exact: true }).fill(value.modelCode);
  await wizardStep(page, 1); await form.getByLabel('SKU *', { exact: true }).fill(value.sku); await form.getByLabel('Barkod *', { exact: true }).fill(value.barcode);
  await form.getByLabel('Renk', { exact: true }).fill('Beyaz'); await form.getByLabel('Beden', { exact: true }).fill('M');
  const stock=form.locator('[data-step="1"] input[name="stock"]');await expect(stock).toHaveCount(1);if(await stock.isEditable())await stock.fill(value.stock || '0');else {await expect(stock).toHaveAttribute('readonly','');await expect(stock).toHaveValue('0');}
  await wizardStep(page, 2); await form.getByLabel('Web satış fiyatı (₺) *', { exact: true }).fill(value.price || '100,00');
}
