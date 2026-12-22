import type { Metadata } from 'next';
import './globals.css';
import './brand-theme.css';
import './hub-visual.css';
import './zentra-account.css';

export const metadata: Metadata = {
  title: 'Zentra Inventory · Yönetim',
  description: 'Merkezi ürün, stok ve kanal yönetimi',
  robots: { index: false, follow: false },
  icons: { icon: [{ url: "/zentra-mark.svg", type: "image/svg+xml" }, { url: "/zentra.ico", sizes: "any" }] },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="tr"><body className="zentra-console hub-visual">{children}</body></html>;
}
