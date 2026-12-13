const description = style => `TEST/SENTETİK — ${style} için yerel örnek katalog. Ürün adları, fiyatlar, beden/renkler ve stoklar test verisidir; gerçek satış kaydı değildir. Fotoğraflar mevcut ürün referanslarından alınır; sentetik varyantlar fotoğrafla doğrulanmış gerçek stok seçenekleri değildir.`;
const definitions = [
  { key: 'KADIFE', name: 'TEST/SENTETİK · Taş detaylı kadife', category: 'TEST/SENTETİK Abiye', photos: ['/images/kadife-1.jpg', '/images/kadife-2.jpg', '/images/kadife-3.jpg'], colors: ['Açık mavi', 'Gece mavisi'], price: 159900 },
  { key: 'SATEN', name: 'TEST/SENTETİK · Drapeli saten', category: 'TEST/SENTETİK Saten', photos: ['/images/saten-alternative-1.jpg', '/images/saten-alternative-2.jpg'], colors: ['Yeşil', 'Bordo'], price: 129900 },
  { key: 'PELERIN', name: 'TEST/SENTETİK · Pelerinli abiye', category: 'TEST/SENTETİK Abiye', photos: ['/images/pelerinli-1.jpg'], colors: ['Siyah', 'Mürdüm'], price: 189900 },
  { key: 'TRANSPARAN', name: 'TEST/SENTETİK · Transparan detay', category: 'TEST/SENTETİK Özel seri', photos: ['/images/transparan-1.jpg', '/images/transparan-2.webp', '/images/transparan-3.webp'], colors: ['Siyah', 'Antrasit'], price: 219900, soldOut: true },
];

export const sampleProducts = definitions.map((product, productIndex) => ({
  name: product.name, description: description(product.name), brand: 'TEST/SENTETİK ZENTRA INVENTORY', category: product.category, modelCode: `SYNTHETIC-${product.key}`, images: product.photos,
  variants: product.colors.flatMap((color, colorIndex) => ['36', '38', '40'].map((size, sizeIndex) => ({
    sku: `SYNTHETIC-${product.key}-${colorIndex + 1}-${size}`, barcode: `SYNTHETIC-${productIndex + 1}-${colorIndex + 1}-${size}`, options: { Beden: size, Renk: color }, priceCents: product.price + sizeIndex * 1000, listPriceCents: product.price + 20000, vatRate: 20, origin: 'TR', initialStock: product.soldOut ? 0 : [12, 8, 6][sizeIndex],
  }))),
}));

export const seedDescription = { format: 1, scope: 'isolated-synthetic', products: 4, variants: 24, published: 4, soldOutProduct: 'SYNTHETIC-TRANSPARAN', initialBalance: 156, reservationMinutes: 15, accountRoles: ['admin', 'operator'] };
