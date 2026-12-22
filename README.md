# Zentra Inventory

<img src="apps/console/public/zentra-mark.svg" width="52" height="52" alt="Zentra Z mark">

[![CI](https://github.com/aliceinchainsz-hue/zentra-inventory/actions/workflows/ci.yml/badge.svg)](https://github.com/aliceinchainsz-hue/zentra-inventory/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%3E%3D22.6-339933)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-15%2B-336791)
![Version](https://img.shields.io/badge/version-0.3.2-blue)

Open-source product, stock and multi-channel sales management (web store + Trendyol).
**PostgreSQL + NestJS API + Next.js Console**, MIT licensed.

**Try it with one command:** `docker compose up --build` and open http://127.0.0.1:3000 (local install without Docker: see [Quick start](#quick-start)).

| Overview | Products |
| --- | --- |
| ![Console overview with synthetic demo data](docs/assets/console-overview.png) | ![Product list with synthetic demo data](docs/assets/console-products.png) |

<sub>Zentra Hub-inspired smoked glass, abstract charcoal/steel lighting and a sliding selection lens. Existing workflows and terminology are unchanged. Overview and products use synthetic demo data only; regenerate them with `scripts/capture-readme-screenshots.mjs`.</sub>

<img src="docs/assets/console-account-setup.jpg" width="620" alt="Zentra Inventory first-run account setup with empty fields">

<sub>First run: create the local administrator. The fields shown are empty.</sub>


> 🇹🇷 Türkçe açıklama aşağıdadır. / Turkish section below.

## Architecture
```
apps/
  api/        NestJS (Express) REST API + background worker, PostgreSQL via pg
    migrations/   additive SQL migrations 001-020 (npm run migrate)
    src/channels/ marketplace adapters (Trendyol), validation, brand identity
  console/    Next.js admin console (products, variants, stock, shortfalls, receipts, orders, channels)
packages/
  publication-contract/  signed public-catalog contract shared by the API
scripts/      cross-platform test runner, setup/dev helpers, privacy scan
  local/      optional Windows operations tooling (backup/restore, secure material)
docs/         documentation index: docs/README.md
```
- One database = one company. A fresh install starts with an **empty default profile**
  ("Default Company", no products, no channels, no credentials).
- Stock is tracked per variant with reservations, allocations and safety stock; every change
  is journaled.

## Requirements
- Node.js 22.6+ (24 recommended), npm 10+
- PostgreSQL 15+ (17 tested)
- Optional: Docker 24+ with Compose v2

## Quick start
**Docker (development stack, one command):**
```bash
docker compose up --build        # PostgreSQL + API (:4100) + Console (:3000), Trendyol OFF
```
**Without Docker** (PostgreSQL 15+ running locally):
```bash
npm install
npm run setup     # creates apps/api/.env + apps/console/.env.local from .env.example
# edit DATABASE_URL in apps/api/.env, then run again to apply migrations:
npm run setup
npm run dev       # API http://127.0.0.1:4100 + Console http://127.0.0.1:3000
npm run worker    # optional background sync worker
```
On first start the API asks for the one-time setup token (`SETUP_TOKEN_FILE`) to create the
first administrator.

**Production images** (compiled API + built console): see [Dockerfile.production](Dockerfile.production).
For a separate Windows loopback build, see [Windows local startup and safe upgrading](docs/WINDOWS-LOCAL.md).
The API prints a warning when it listens on all interfaces (`HOST=0.0.0.0`); publish it only on
loopback, inside a container network or behind a TLS reverse proxy.

## Trendyol integration (off by default)
The marketplace adapter is safe-by-default: without `TRENDYOL_SELLER_ID`, `TRENDYOL_API_KEY`,
`TRENDYOL_API_SECRET` **and** explicit flags (`TRENDYOL_PROVIDER_CONFIRMED`,
`TRENDYOL_WRITES_ENABLED`, `TRENDYOL_ORDER_INGEST_ENABLED`, ...) nothing is sent or ingested.
`TRENDYOL_ENVIRONMENT` defaults to `stage`; production writes need
`TRENDYOL_PRODUCTION_WRITES_ENABLED=true`. Credentials can also be stored in the encrypted
in-app vault. Brand display aliases are configuration only (`TRENDYOL_BRAND_ALIASES`).

## Stock and price rules
- **Physical stock never goes below zero** (database CHECK, migration 019). When a sale has
  already happened beyond stock (Trendyol order, late website payment), the missing quantity is
  recorded as an open **stock shortfall** and the variant is suspended (INV-002).
- Console → Inventory → **Stock shortfalls** lists open shortfalls. After a goods receipt, use
  **Settle from stock**; a shortfall can also be written off with an audited reason.
  API: `GET /api/inventory/shortfalls`, `POST /api/inventory/shortfalls/:id/settle`.
- Each variant's Trendyol price is **linked** to the website price (default) or **independent**
  (INV-005). Set it in the price editor or with `PATCH /api/variants/:id/trendyol-price-policy`
  `{"linked": true|false}`. Channel-managed products are always linked.
  Details: [docs/KNOWN-ISSUES.md](docs/KNOWN-ISSUES.md).

## Purchase suggestions
Console -> Inventory operations -> **Satın alma önerileri** (API: GET /api/inventory/operations/reorder?coverDays=30&lookbackDays=30)
lists, per supplier, what to order: target = critical quantity + expected demand for coverDays (from sales of the last
lookbackDays), shortfall rounded up to whole packages, estimated cost from the unit cost. It is read-only.

## Suppliers
Console -> Inventory operations -> **Tedarikçiler**: supplier records (add, rename, deactivate, delete unused).
Variant details offer registered suppliers in the supplier field and still accept free text; reorder suggestions
and stock valuation group by supplier record. See [docs/API.md](docs/API.md#suppliers-030-unreleased).

## Stock valuation and API reference
Console -> Inventory operations -> **Stok değeri** (GET /api/inventory/operations/valuation): physical stock x unit
cost per variant and supplier; variants without a cost are listed separately. Every HTTP route is listed in
[docs/API.md](docs/API.md) (generated from the controllers, checked by a test).

## Zentra Finance interop
`npm run export:interop -- --from 2026-01-01 --to 2026-01-31 [--csv]` writes a `zentra-interop`
v1 bundle (products + sales documents, JSON and CSV) that Zentra Finance imports as-is. Zentra
Finance owns the contract; a cross-project test validates the export with Finance's own
validator. Format and mapping: [docs/INTEROP_FORMAT.md](docs/INTEROP_FORMAT.md).

## Tests
```bash
npm test                   # API + Console unit tests (cross-platform, no PowerShell)
npm run typecheck          # API + Console TypeScript
npm run privacy            # privacy scan: machine paths, personal contact data, seller ids
npm run test:integration   # PostgreSQL suite: throw-away local clusters, one migrated DB per file
npm run test:e2e           # Playwright browser tests (npx playwright install first)
```

---

## 🇹🇷 Türkçe

Zentra Inventory; ürün, stok ve çok kanallı satış (web mağaza + Trendyol) yönetimi için açık
kaynak (MIT) bir sistemdir. **PostgreSQL + NestJS API + Next.js Yönetim Konsolu** kullanır.

**Tek komutla deneyin:** `docker compose up --build` ve ardından http://127.0.0.1:3000 (Docker olmadan yerel kurulum: aşağıdaki Kurulum bölümü).

Ekran görüntüleri (yukarıda) yalnızca sentetik demo verisi içerir.


### Mimari
- `apps/api`: NestJS REST API ve arka plan işçisi; PostgreSQL, ek-yalnız SQL migration'ları (001-020).
- `apps/console`: Next.js yönetim konsolu (ürün, varyant, stok, stok açıkları, mal kabul, sipariş, kanallar).
- `packages/publication-contract`: API'nin kullandığı imzalı genel katalog sözleşmesi.
- `scripts/`: platformlar arası test koşucusu, kurulum/geliştirme yardımcıları, gizlilik taraması;
  `scripts/local` isteğe bağlı Windows araçları.
- Bir veritabanı = bir firma. Yeni kurulum **boş varsayılan profil** ile açılır
  ("Default Company"; ürün, kanal veya kimlik bilgisi yoktur).
- Stok varyant bazında rezervasyon, tahsis ve emniyet stoğu ile izlenir; her değişiklik günlüğe yazılır.

### Gereksinimler
- Node.js 22.6+ (24 önerilir), npm 10+
- PostgreSQL 15+ (17 ile test edildi)
- İsteğe bağlı: Docker 24+ ve Compose v2

### Kurulum
**Docker ile (geliştirme ortamı, tek komut):**
```bash
docker compose up --build        # PostgreSQL + API (:4100) + Konsol (:3000), Trendyol KAPALI
```
**Docker olmadan** (yerelde çalışan PostgreSQL 15+):
```bash
npm install
npm run setup     # .env.example'dan apps/api/.env ve apps/console/.env.local oluşturur
# apps/api/.env içindeki DATABASE_URL'i düzenleyin, migration'lar için tekrar çalıştırın:
npm run setup
npm run dev       # API http://127.0.0.1:4100 + Konsol http://127.0.0.1:3000
npm run worker    # isteğe bağlı arka plan senkron işçisi
```
İlk açılışta API, ilk yöneticiyi oluşturmak için tek kullanımlık kurulum belirtecini
(`SETUP_TOKEN_FILE`) ister.

**Üretim imajları** (derlenmiş API + derlenmiş konsol): [Dockerfile.production](Dockerfile.production).
API tüm arayüzlerde (`HOST=0.0.0.0`) dinlediğinde uyarı yazar; portu yalnız loopback'te, konteyner
ağında ya da TLS ters vekil arkasında yayınlayın.

### Satın alma önerileri
Konsol -> Stok işlemleri -> **Satın alma önerileri** (API: GET /api/inventory/operations/reorder): tedarikçi bazında, kritik
stok + son satışlara göre beklenen talebi karşılayacak sipariş miktarını paket adedine yuvarlayarak ve tahmini maliyetle
gösterir. Hiçbir kaydı değiştirmez.

### Stok değeri ve API başvurusu
Konsol -> Stok işlemleri -> **Stok değeri**: fiziksel stok x birim maliyet (varyant ve tedarikçi bazında); maliyeti
girilmemiş varyantlar ayrıca listelenir. Tüm HTTP rotaları: [docs/API.md](docs/API.md).

### Trendyol entegrasyonu
Varsayılan olarak **kapalıdır**. `TRENDYOL_SELLER_ID`, `TRENDYOL_API_KEY`, `TRENDYOL_API_SECRET`
**ve** açık bayraklar (`TRENDYOL_PROVIDER_CONFIRMED`, `TRENDYOL_WRITES_ENABLED`,
`TRENDYOL_ORDER_INGEST_ENABLED` vb.) verilmeden hiçbir gönderim veya sipariş alımı yapılmaz.
`TRENDYOL_ENVIRONMENT` varsayılanı `stage`'dir; üretim yazımı ayrıca
`TRENDYOL_PRODUCTION_WRITES_ENABLED=true` ister. Kimlik bilgileri uygulama içi şifreli kasada da
saklanabilir. Marka görünen adları yalnız yapılandırmadır (`TRENDYOL_BRAND_ALIASES`).

### Stok ve fiyat kuralları
- **Fiziksel stok hiçbir zaman eksiye düşmez** (veritabanı CHECK kısıtı, migration 019). Stoktan
  fazla gerçekleşmiş bir satışta (Trendyol siparişi, geç gelen web ödemesi) eksik miktar açık
  **stok açığı** olarak kaydedilir ve varyant satışa kapatılır (INV-002).
- Konsol → Stok → **Stok açıkları** açık kayıtları listeler. Mal kabulünden sonra
  **Stoktan kapat** ile açığı kapatın; gerekirse gerekçesi denetim kaydına yazılarak silinebilir.
  API: `GET /api/inventory/shortfalls`, `POST /api/inventory/shortfalls/:id/settle`.
- Her varyantın Trendyol fiyatı web fiyatına **bağlı** (varsayılan) ya da **bağımsız** olabilir
  (INV-005). Fiyat düzenleme penceresinden veya `PATCH /api/variants/:id/trendyol-price-policy`
  `{"linked": true|false}` ile ayarlanır. Kanal tarafından yönetilen ürünler her zaman bağlıdır.
  Ayrıntılar: [docs/KNOWN-ISSUES.md](docs/KNOWN-ISSUES.md).

### Zentra Finance birlikte çalışabilirliği
`npm run export:interop -- --from 2026-01-01 --to 2026-01-31 [--csv]` komutu Zentra Finance'ın
doğrudan içe aktardığı `zentra-interop` v1 paketini (ürünler + satış belgeleri, JSON ve CSV)
üretir. Sözleşmenin sahibi Zentra Finance'tır; projeler arası test, dışa aktarımı Finance'ın kendi
doğrulayıcısıyla denetler. Biçim ve eşleme: [docs/INTEROP_FORMAT.md](docs/INTEROP_FORMAT.md).

### Testler
```bash
npm test                   # API + Konsol birim testleri (PowerShell gerekmez)
npm run typecheck          # API + Konsol TypeScript denetimi
npm run privacy            # gizlilik taraması: makine yolları, kişisel iletişim verisi, satıcı kimlikleri
npm run test:integration   # PostgreSQL paketi: tek kullanımlık yerel kümeler, dosya başına bir veritabanı
npm run test:e2e           # Playwright tarayıcı testleri (önce npx playwright install)
```

Belgeler: [docs/README.md](docs/README.md). Katkı: `CONTRIBUTING.md`. Güvenlik: `SECURITY.md`.

## Contributing
See [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md),
[SECURITY.md](SECURITY.md), [CHANGELOG.md](CHANGELOG.md) and [docs/README.md](docs/README.md).

## License
MIT © 2026 Zentra Contributors
