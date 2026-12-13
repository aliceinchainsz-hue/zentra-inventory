import 'reflect-metadata';
import { Db } from './db.js';
import { CheckoutService } from './checkout.js';
import { SyncService } from './sync.js';
import { checkConfiguration } from './config.js';
import { OrderPoller } from './order-poller.js';

checkConfiguration();
const db = new Db();
const checkout = new CheckoutService(db);
const sync = new SyncService(db);
const orders = new OrderPoller(db);
let stopped = false;
process.on('SIGINT', () => { stopped = true; });
process.on('SIGTERM', () => { stopped = true; });

try {
  await db.companyProfile();
  while (!stopped) {
    try { await checkout.expireTestReservations(); await orders.tick(); await sync.tick(); }
    catch {
      // Never log provider payloads, connection strings or customer data.
      process.stderr.write('Çalışan döngüsü tamamlanamadı; bağlantı ve migration durumunu kontrol edin.\n');
    }
    if (!stopped) await new Promise((resolve) => setTimeout(resolve, 5000));
  }
} finally { await db.onModuleDestroy(); }
