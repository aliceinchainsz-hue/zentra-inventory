-- INV-002: one stock rule for marketplace sales.
-- A marketplace sale that already happened and exceeds physical stock does not
-- push the physical balance below zero; the missing quantity is kept as an open
-- stock shortfall on the review record and the variant is suspended.
-- (A database CHECK (balance >= 0) is deferred until the website late-payment
-- path, which still records paid shortfalls as a negative balance, is migrated;
-- see docs/KNOWN-ISSUES.md.)
ALTER TABLE stock_issues ADD COLUMN shortfall_quantity integer
 CHECK (shortfall_quantity IS NULL OR shortfall_quantity > 0);
