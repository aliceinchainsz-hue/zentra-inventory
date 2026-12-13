const record = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const integer = (value: unknown, minimum: number, maximum: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum;

// Validate only the frozen inventory POST receipt, before its retry key/form is
// retired. Backend authorization, posting and saved idempotency receipts remain
// authoritative; never compare a replay with a later displayed stock snapshot.
export function inventoryOutcomeMatches(operation: string, body: unknown, value: unknown): boolean {
  const input = record(body), outcome = record(value);
  if (!input || !outcome || outcome.ok !== true || typeof input.reason !== 'string') return false;
  const reason = input.reason.trim();
  const amountField = operation === 'adjust' ? 'delta' : 'quantity';
  if (reason.length < 5 || reason.length > 500 || Object.keys(input).length !== 2 || !Object.hasOwn(input, amountField)) return false;
  if (operation === 'adjust') return integer(input.delta, -1000000, 1000000) && input.delta !== 0 && integer(outcome.balance, -2147483648, 2147483647);
  if (operation === 'safety') return integer(input.quantity, 0, 1000000) && outcome.safety === input.quantity;
  if (operation !== 'allocate' || !integer(input.quantity, 0, 20000)) return false;
  if (outcome.state === 'unchanged') return true; // The actual no-op receipt has no allocated field.
  if (outcome.state === 'held_pending_channel') return input.quantity > 0 && outcome.allocated === input.quantity;
  // Decreases preserve the OLD allocation until reconciliation. Old storage is
  // a nonnegative PostgreSQL integer; only the NEW target is limited to 20000.
  return outcome.state === 'reconciliation_required' && integer(outcome.allocated, 0, 2147483647) && outcome.allocated > input.quantity;
}

// Issue resolution has a deliberately small receipt: the backend returns only
// { ok: true }, including an already-resolved issue. It does not echo a target,
// balance or audit identity, so those fields cannot be used to confirm it.
export function issueResolutionOutcomeMatches(body: unknown, value: unknown): boolean {
  const input = record(body), outcome = record(value);
  // INV-002: an audited shortfall write-off adds exactly { writeOff: true } to the reason.
  const keys = Object.keys(input ?? {}).sort().join(',');
  if (!input || !outcome || outcome.ok !== true || !(keys === 'reason' || (keys === 'reason,writeOff' && input.writeOff === true)) || typeof input.reason !== 'string') return false;
  const reason = input.reason.trim();
  return reason.length >= 10 && reason.length <= 500;
}
