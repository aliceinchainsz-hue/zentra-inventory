-- INV-002 (completion): physical balance is never negative, on every path.
-- Shortfalls (sales that already happened beyond physical stock) are open records
-- on stock_issues: shortfall_quantity (total missing) and shortfall_settled
-- (covered later by received stock or explicitly written off).
ALTER TABLE stock_issues ADD COLUMN shortfall_settled integer NOT NULL DEFAULT 0;
ALTER TABLE stock_issues ADD CONSTRAINT stock_issues_shortfall_settled_valid
 CHECK (shortfall_settled >= 0 AND shortfall_settled <= coalesce(shortfall_quantity, 0));

-- Reclassify existing negative balances without losing data: the missing quantity
-- becomes an open shortfall, an append-only ledger movement brings the balance to
-- zero (sum of movements still equals the balance) and the variant is suspended
-- until a person reviews it.
INSERT INTO stock_issues(id,variant_id,reference,kind,detail,shortfall_quantity)
 SELECT gen_random_uuid(),b.variant_id,'migration-019:'||b.variant_id::text,'count_shortfall',
  'Migration 019: negative physical balance reclassified as an open stock shortfall.',-b.balance
 FROM inventory_balances b WHERE b.balance<0;
INSERT INTO inventory_movements(id,variant_id,kind,delta,balance_after,reference,reason)
 SELECT gen_random_uuid(),b.variant_id,'shortfall_reclassified',-b.balance,0,'migration-019:'||b.variant_id::text,
  'Migration 019: negative balance moved to an open stock shortfall record.'
 FROM inventory_balances b WHERE b.balance<0;
UPDATE inventory_balances SET balance=0,suspended=true,version=version+1,updated_at=now() WHERE balance<0;
ALTER TABLE inventory_balances ADD CONSTRAINT inventory_balances_balance_nonnegative CHECK (balance >= 0);
