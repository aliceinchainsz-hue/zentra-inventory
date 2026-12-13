export const RECEIPT_JOURNAL_KEY = 'zentra.console.receipts.v1';
export type ReceiptPending = { actorId: string; signature: string; key: string; reviewRequired: boolean };
type StorageAccess = Pick<Storage, 'getItem' | 'setItem'>;
type Journal = { version: 1; entries: ReceiptPending[] };
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const digest = /^[\da-f]{64}$/;
const canonicalActor = (actorId: string) => uuid.test(actorId) ? actorId.toLowerCase() : actorId;
const journalError = () => new Error('Mal kabulü kurtarma kaydı okunamadı. Yeni stok girişi başlatmadan önce kayıtlı mal kabulünü kontrol edin.');
const storageError = () => new Error('Mal kabulü işlem anahtarı güvenle saklanamadı; yeni stok girişi gönderilmedi.');

function read(storage: StorageAccess): Journal {
  let raw: string | null;
  try { raw = storage.getItem(RECEIPT_JOURNAL_KEY); } catch { throw journalError(); }
  if (raw === null) return { version: 1, entries: [] };
  try {
    const journal: unknown = JSON.parse(raw);
    if (!journal || typeof journal !== 'object' || Array.isArray(journal) || !('version' in journal) || journal.version !== 1 || !('entries' in journal) || !Array.isArray(journal.entries) || journal.entries.length > 50 || Object.keys(journal).length !== 2) throw journalError();
    const actors = new Set<string>();
    for (const entry of journal.entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).sort().join(',') !== 'actorId,key,reviewRequired,signature' ||
          typeof entry.actorId !== 'string' || !entry.actorId.length || entry.actorId.length > 1024 || entry.actorId !== canonicalActor(entry.actorId) || actors.has(entry.actorId) ||
          typeof entry.signature !== 'string' || !digest.test(entry.signature) || typeof entry.key !== 'string' || !uuid.test(entry.key) || typeof entry.reviewRequired !== 'boolean') throw journalError();
      actors.add(entry.actorId);
    }
    return journal as Journal;
  } catch { throw journalError(); }
}

export function readReceiptPending(actorId: string, storage: StorageAccess = sessionStorage): ReceiptPending | null {
  return read(storage).entries.find(entry => entry.actorId === canonicalActor(actorId)) ?? null;
}

export function claimReceiptPending(actorId: string, signature: string, storage: StorageAccess = sessionStorage, createKey: () => string = () => crypto.randomUUID()): ReceiptPending {
  actorId = canonicalActor(actorId);
  if (!actorId.length || actorId.length > 1024 || !digest.test(signature)) throw journalError();
  const journal = read(storage), existing = journal.entries.find(entry => entry.actorId === actorId);
  if (existing) {
    if (existing.signature !== signature) throw new Error('Sonucu doğrulanmamış farklı bir mal kabulü var. Korunan işlem doğrulanmadan yeni miktar veya gerekçe ile gönderim yapılamaz.');
    if (existing.reviewRequired) throw new Error('Korunan işlem anahtarı inceleme gerektiriyor. Yeni gönderim yapılamaz; kayıtlı sonucu kontrol edin.');
    return existing;
  }
  if (journal.entries.length >= 50) throw journalError();
  const entry = { actorId, signature, key: createKey(), reviewRequired: false };
  if (!uuid.test(entry.key)) throw storageError();
  journal.entries.push(entry);
  try {
    storage.setItem(RECEIPT_JOURNAL_KEY, JSON.stringify(journal));
    const saved = readReceiptPending(actorId, storage);
    if (!saved || saved.key !== entry.key || saved.signature !== signature) throw storageError();
  } catch { throw storageError(); }
  return entry;
}

const same = (left: ReceiptPending, right: ReceiptPending) => left.actorId === canonicalActor(right.actorId) && left.signature === right.signature && left.key === right.key;

export function requireReceiptReview(expected: ReceiptPending, storage: StorageAccess = sessionStorage) {
  const journal = read(storage), entry = journal.entries.find(entry => entry.actorId === canonicalActor(expected.actorId));
  if (!entry || !same(entry, expected)) throw journalError();
  entry.reviewRequired = true;
  try { storage.setItem(RECEIPT_JOURNAL_KEY, JSON.stringify(journal)); } catch { throw storageError(); }
  if (!readReceiptPending(expected.actorId, storage)?.reviewRequired) throw storageError();
}

export function completeReceiptPending(expected: ReceiptPending, storage: StorageAccess = sessionStorage) {
  const journal = read(storage), entry = journal.entries.find(entry => entry.actorId === canonicalActor(expected.actorId));
  if (!entry) return;
  if (!same(entry, expected)) throw journalError();
  journal.entries = journal.entries.filter(value => value !== entry);
  try { storage.setItem(RECEIPT_JOURNAL_KEY, JSON.stringify(journal)); } catch { throw storageError(); }
  if (readReceiptPending(expected.actorId, storage)) throw journalError();
}
