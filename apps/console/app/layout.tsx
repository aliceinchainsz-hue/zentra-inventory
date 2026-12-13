import type { Metadata } from 'next';
import './globals.css';
import './brand-theme.css';

export const metadata: Metadata = {
  title: 'Zentra Inventory · Yönetim',
  description: 'Merkezi ürün, stok ve kanal yönetimi',
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="tr"><body className="zentra-console">{children}</body></html>;
}
