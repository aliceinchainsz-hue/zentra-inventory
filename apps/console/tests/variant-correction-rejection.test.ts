import test from 'node:test';
import assert from 'node:assert/strict';
import { variantCorrectionSignature, readVariantCorrectionAttempt, readVariantCorrectionRejection, type VariantCorrectionExpected, type VariantCorrectionIntent } from '../lib/variant-correction-contract.ts';
import { claimVariantCorrectionPending, completeVariantCorrectionPending, retireRejectedVariantCorrectionPending, holdVariantCorrectionPending, readVariantCorrectionPending, VARIANT_CORRECTION_JOURNAL_KEY } from '../lib/variant-correction-journal.ts';

const actor = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', variant = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', product = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', key = 'CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC', foreign = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const intent: VariantCorrectionIntent = { sku: ' MiXeD-İpek%_ ', barcode: '000AbC-İ._', options: { size: ' M ', color: 'İpek', '': '' } };
const expected = async (value = intent): Promise<VariantCorrectionExpected> => ({ actorId: actor, variantId: variant, productId: product, key, signature: await variantCorrectionSignature(actor, variant, value) });
class MemoryStorage {
  values = new Map<string, string>(); writes: string[] = []; failWrite = false; failRead = false; badReadback = false;
  getItem(name: string) { if (this.failRead) throw Error('read unavailable'); const raw = this.values.get(name) ?? null; return this.badReadback && raw !== null ? raw + ' ' : raw; }
  setItem(name: string, raw: string) { if (this.failWrite) throw Error('write unavailable'); this.writes.push(name); this.values.set(name, raw); }
}

const terminalRejection = (value = intent) => ({ ok: false as const, actorId: actor, variantId: variant, productId: product, idempotencyKey: key, code: 'VARIANT_CORRECTION_IDENTITY_CONFLICT' as const, intent: structuredClone(value) });
const rejectedAttempt = (value = intent) => ({ state: 'rejected', actorId: actor, variantId: variant, idempotencyKey: key, rejection: terminalRejection(value) });

test('durable rejected attempt binds original intent and captures proof before asynchronous signature validation', async () => {
  const wanted = await expected(), value = rejectedAttempt(), captured = structuredClone(value), bound = { ...wanted };
  const reading = readVariantCorrectionAttempt(value, bound);
  value.rejection.intent.options.color = 'LATE-MUTATION'; value.rejection.productId = foreign; value.actorId = foreign; bound.signature = 'b'.repeat(64);
  assert.deepEqual(await reading, captured);
  assert.deepEqual(await readVariantCorrectionRejection(terminalRejection(), wanted), terminalRejection());
});
test('malformed, cross-actor and nonterminal rejected evidence never authorizes retirement', async () => {
  const wanted = await expected(), base = terminalRejection();
  for (const rejection of [null, { ...base, ok: true }, { ...base, actorId: foreign }, { ...base, actorId: actor.toUpperCase() }, { ...base, variantId: foreign }, { ...base, productId: foreign }, { ...base, idempotencyKey: key.toLowerCase() }, { ...base, code: 'VARIANT_CORRECTION_BUSY' }, { ...base, code: 'IDEMPOTENCY_CONFLICT' }, { ...base, intent: { ...intent, sku: intent.sku.trim() } }, { ...base, extra: true }]) {
    const storage = new MemoryStorage(); claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => key);
    const before = storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY), writes = storage.writes.length;
    await assert.rejects(retireRejectedVariantCorrectionPending(wanted, rejection, storage));
    assert.equal(storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY), before); assert.equal(storage.writes.length, writes);
  }
  for (const envelope of [{ ...rejectedAttempt(), extra: true }, { ...rejectedAttempt(), actorId: foreign }, { ...rejectedAttempt(), rejection: undefined }, { state: 'unconfirmed', actorId: actor, variantId: variant, idempotencyKey: key }, { status: 409, code: 'VARIANT_CORRECTION_IDENTITY_CONFLICT' }]) {
    const storage = new MemoryStorage(); claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => key);
    const before = storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY); await assert.rejects(retireRejectedVariantCorrectionPending(wanted, envelope, storage)); assert.equal(storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY), before);
  }
});
test('terminal retirement preserves foreign entries and legacy bytes; replacement explicitly requires a different UUID', async () => {
  const storage = new MemoryStorage(), wanted = await expected(), replacement = { ...intent, sku: 'VALID-REPLACEMENT' };
  for (const name of ['zentra.console.operations.v1', 'zentra.console.prices.v1', 'zentra.console.receipts.v1', 'zentra.console.product-edits.v1']) storage.values.set(name, 'UNCHANGED-LEGACY-BYTES');
  claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => key);
  const other = claimVariantCorrectionPending(foreign, variant, product, wanted.signature, storage, () => foreign);
  await retireRejectedVariantCorrectionPending(wanted, terminalRejection(), storage);
  assert.equal(readVariantCorrectionPending(actor, variant, storage), null); assert.deepEqual(readVariantCorrectionPending(foreign, variant, storage), other);
  const signature = await variantCorrectionSignature(actor, variant, replacement), retired = storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY);
  for (const repeated of [key, key.toLowerCase()]) assert.throws(() => claimVariantCorrectionPending(actor, variant, product, signature, storage, () => repeated, key));
  assert.equal(storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY), retired);
  const next = claimVariantCorrectionPending(actor, variant, product, signature, storage, () => foreign, key);
  assert.equal(next.key, foreign); assert.notEqual(next.key.toLowerCase(), key.toLowerCase()); assert.equal(next.signature, signature);
  for (const [name, raw] of storage.values) if (name !== VARIANT_CORRECTION_JOURNAL_KEY) assert.equal(raw, 'UNCHANGED-LEGACY-BYTES');
  assert.ok(storage.writes.every(name => name === VARIANT_CORRECTION_JOURNAL_KEY));
});
test('sticky conflict and unknown missing operation stay protected even with a well-formed terminal proof', async () => {
  const storage = new MemoryStorage(), wanted = await expected();
  await assert.rejects(retireRejectedVariantCorrectionPending(wanted, terminalRejection(), storage)); assert.equal(storage.writes.length, 0);
  const saved = claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => key); holdVariantCorrectionPending(saved, 'conflict', storage);
  const before = storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY); await assert.rejects(retireRejectedVariantCorrectionPending(wanted, terminalRejection(), storage, true)); assert.equal(storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY), before);
});
test('post-write throw and retirement readback failure require exact proof retry and preserve a later replacement key', async () => {
  for (const mode of ['write-after-throw', 'readback-failure']) {
    const storage = new MemoryStorage(), wanted = await expected(); claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => key);
    let writtenRetirement = false, fail = true;
    const guarded = {
      getItem(name: string) { if (name === VARIANT_CORRECTION_JOURNAL_KEY && writtenRetirement && fail && mode === 'readback-failure') throw Error('retirement readback denied'); return storage.getItem(name); },
      setItem(name: string, raw: string) { storage.setItem(name, raw); if (name === VARIANT_CORRECTION_JOURNAL_KEY && JSON.parse(raw).entries.every((entry: { actorId: string }) => entry.actorId !== actor)) { writtenRetirement = true; if (fail && mode === 'write-after-throw') throw Error('write completed then threw'); } },
    };
    await assert.rejects(retireRejectedVariantCorrectionPending(wanted, terminalRejection(), guarded));
    assert.equal(JSON.parse(storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY)!).entries.length, 0);
    fail = false; await assert.rejects(retireRejectedVariantCorrectionPending(wanted, terminalRejection(), guarded));
    await retireRejectedVariantCorrectionPending(wanted, terminalRejection(), guarded, true);
    const signature = await variantCorrectionSignature(actor, variant, { ...intent, sku: 'NEXT-AFTER-RETIRE' }); claimVariantCorrectionPending(actor, variant, product, signature, storage, () => foreign, key);
    const next = storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY); await assert.rejects(retireRejectedVariantCorrectionPending(wanted, terminalRejection(), guarded, true)); assert.equal(storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY), next);
  }
});
test('owner invalidation during terminal digest prevents every storage read and write', async () => {
  const storage = new MemoryStorage(), wanted = await expected(); claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => key);
  const before = storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY); let current = true, reads = 0, writes = 0;
  const guarded = { getItem(name: string) { if (!current) throw Error('OWNER_CHANGED'); ++reads; return storage.getItem(name); }, setItem(name: string, raw: string) { if (!current) throw Error('OWNER_CHANGED'); ++writes; storage.setItem(name, raw); } };
  const retiring = retireRejectedVariantCorrectionPending(wanted, terminalRejection(), guarded); current = false;
  await assert.rejects(retiring); assert.equal(reads, 0); assert.equal(writes, 0); assert.equal(storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY), before);
});
test('replacement installed while terminal digest is pending cannot be retired by the older proof', async () => {
  const storage = new MemoryStorage(), wanted = await expected(); claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => key);
  const signature = await variantCorrectionSignature(actor, variant, { ...intent, sku: 'REPLACEMENT-DURING-DIGEST' });
  const retiring = retireRejectedVariantCorrectionPending(wanted, terminalRejection(), storage);
  completeVariantCorrectionPending(wanted, storage); claimVariantCorrectionPending(actor, variant, product, signature, storage, () => foreign, key);
  const next = storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY), writes = storage.writes.length;
  await assert.rejects(retiring); assert.equal(storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY), next); assert.equal(storage.writes.length, writes);
});
test('sticky conflict or missing entry appearing on the second retirement read blocks removal', async () => {
  for (const mode of ['conflict', 'missing']) {
    const storage = new MemoryStorage(), wanted = await expected(); claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => key);
    let reads = 0; const writes = storage.writes.length;
    const interleaved = { getItem(name: string) { if (name === VARIANT_CORRECTION_JOURNAL_KEY && ++reads === 2) { const value = JSON.parse(storage.values.get(name)!); if (mode === 'conflict') value.entries[0].hold = 'conflict'; else value.entries = []; storage.values.set(name, JSON.stringify(value)); } return storage.getItem(name); }, setItem(name: string, raw: string) { storage.setItem(name, raw); } };
    await assert.rejects(retireRejectedVariantCorrectionPending(wanted, terminalRejection(), interleaved));
    assert.equal(storage.writes.length, writes); if (mode === 'conflict') assert.equal(readVariantCorrectionPending(actor, variant, storage)?.hold, 'conflict'); else assert.equal(readVariantCorrectionPending(actor, variant, storage), null);
  }
});
