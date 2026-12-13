import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { companyId, ZENTRA_COMPANY_ID } from './company-boundary.js';
import {readStoreContactConfiguration} from './store-contact-policy.js';
export const apiRoot = fileURLToPath(new URL('../', import.meta.url)).replace(/[\\/]dist[\\/]?$/, '');
loadEnv({path: resolve(apiRoot, '.env'), quiet: true});
export const settings = {
  production: process.env.NODE_ENV === 'production',
  secureCookies: process.env.NODE_ENV === 'production' || process.env.SESSION_COOKIE_SECURE === 'true',
  sessionCookieName: process.env.SESSION_COOKIE_NAME ?? 'zn_session',
  databaseUrl: process.env.DATABASE_URL ?? '',
  companyId: process.env.INVENTORY_COMPANY_ID ?? ZENTRA_COMPANY_ID,
  companyFilesRoot: process.env.INVENTORY_FILES_ROOT,
  localProfileFile: process.env.INVENTORY_PROFILE_FILE,
  localProfileSha256: process.env.INVENTORY_PROFILE_SHA256,
  powershellPath: process.env.INVENTORY_POWERSHELL ?? 'pwsh',
  port: Number(process.env.PORT ?? 4100),
  host: process.env.HOST ?? '127.0.0.1',
  origins: (process.env.ALLOWED_ORIGINS ?? 'http://127.0.0.1:3000,http://localhost:3000,http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:4173,http://localhost:4173').split(',').map(x=>x.trim()),
  paymentMode: process.env.PAYMENT_MODE ?? 'test',
  closedPreview: process.env.STORE_CLOSED_PREVIEW === 'true',
  storeContact:readStoreContactConfiguration(process.env),
  setupTokenFile: resolve(apiRoot, process.env.SETUP_TOKEN_FILE ?? '../../.local/setup-token'),
};
export function checkConfiguration() {
  if(!/^[a-zA-Z0-9_]{1,64}$/.test(settings.sessionCookieName))throw new Error('Geçerli oturum çerezi kapsamı gerekli.');
  companyId(settings.companyId);
  if (process.env.STORE_CLOSED_PREVIEW !== undefined && !['true', 'false'].includes(process.env.STORE_CLOSED_PREVIEW)) throw new Error('STORE_CLOSED_PREVIEW true veya false olmalı.');
  if (settings.closedPreview && (settings.production || !['127.0.0.1', 'localhost', '::1'].includes(settings.host))) throw new Error('Kapalı önizleme yalnız yerel loopback geliştirme ortamında açılabilir.');
  if (!settings.databaseUrl) throw new Error('DATABASE_URL gerekli. .env.example dosyasını apps/api/.env olarak kopyalayın (DATABASE_URL is required; see .env.example).');
  if (settings.production && settings.storeContact.mode==='test-checkout') throw new Error('Test ödemesi üretimde kullanılamaz.');
}
