// Console shell model: views, navigation copy and legacy dialog shapes shared by the page and its controller.
import { Dashboard, Product, Settings, SyncJob, User, Variant } from '../lib/domain';
import { type ProductEditRecoveryTarget } from './product-edit';
import { type LegacySessionStamp } from '../lib/legacy-session';
import { type SyncRetryResult } from '../lib/sync-jobs';

export type View = 'overview' | 'products' | 'inventory' | 'orders' | 'sync' | 'external' | 'settings';
export type Session = { user: User; csrfToken: string };
export type BootstrapSnapshot = { session: LegacySessionStamp; dashboard: Dashboard; jobs: SyncJob[]; settings: Settings;acceptedAt:string };
export type JobRetryCapture = { session: LegacySessionStamp; result: SyncRetryResult };
export type LegacyStockDialog = { variant: Variant; product: Product; mode: 'adjust' | 'allocate' | 'safety' | 'price' };
export type LegacyMappingDialog = { variant: Variant; product: Product };
export type ProductCopyDialog = {kind:'copy';product:Product};
export type LegacyProductDialog = Product | 'new' | ProductEditRecoveryTarget | ProductCopyDialog;
export const isProductCopy=(value:LegacyProductDialog):value is ProductCopyDialog=>typeof value==='object'&&'kind' in value&&value.kind==='copy';
export const navigation: { id: View; title: string; icon: string }[] = [
  { id: 'overview', title: 'Genel bakış', icon: 'grid' }, { id: 'products', title: 'Ürünler', icon: 'bag' },
  { id: 'inventory', title: 'Stok & hareketler', icon: 'box' }, { id: 'orders', title: 'Satışlar', icon: 'receipt' }, { id: 'sync', title: 'Senkronizasyon', icon: 'sync' }, { id: 'settings', title: 'Ayarlar', icon: 'settings' },
  { id: 'external', title: 'Dış ürün taslakları', icon: 'bag' },
];
export const viewCopy: Record<View, { eyebrow: string; title: string; description: string }> = {
  overview: { eyebrow: 'İŞİNİZİN MERKEZİ', title: 'Her şey bir arada.', description: 'Ürünleriniz, stoklarınız ve satış kanallarınız için tek bir merkez.' },
  products: { eyebrow: 'KOLEKSİYON', title: 'Ürünleriniz.', description: 'Varyantları düzenleyin, fiyatları yönetin ve kanalların yayın durumunu izleyin.' },
  inventory: { eyebrow: 'DEPO', title: 'Her adedin bir hikâyesi var.', description: 'Satış bakiyesini, ayrılan kapasiteyi ve stok değişikliklerinin nedenlerini görün.' },
  orders: { eyebrow: 'SATIŞ KAYITLARI', title: 'Siparişlerin tek görünümü.', description: 'Web ve Trendyol satışlarını kanal, durum ve referanslarıyla izleyin.' },
  sync: { eyebrow: 'KANALLAR', title: 'Bağlantının öteki tarafı.', description: 'Gönderilen işlemler, doğrulanmış sonuçlar ve dikkat bekleyen hatalar.' },
  external: { eyebrow: 'ÜRÜN TASLAKLARI', title: 'Dış ürünleri inceleyin.', description: 'Eksik alanları tamamlayıp ürünleri kontrollü biçimde yerel kataloğa kabul edin.' },
  settings: { eyebrow: 'ÇALIŞMA ALANI', title: 'Doğru ayar, güvenli işleyiş.', description: 'Bağlantı durumlarını ve geçerli çalışma ortamını kontrol edin.' },
};
