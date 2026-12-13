-- INV-005: explicit per-variant Trendyol price policy.
-- linked (default): the single website price editor moves the Trendyol price pair too.
-- independent: the Trendyol pair is managed separately (platform price editor);
--   a website-only price edit does not queue a marketplace price job.
-- Existing variants whose prices already differ keep their intentional values as independent.
ALTER TABLE variants ADD COLUMN trendyol_price_linked boolean NOT NULL DEFAULT true;
UPDATE variants SET trendyol_price_linked=false
 WHERE (trendyol_price_cents,trendyol_list_price_cents) IS DISTINCT FROM (price_cents,list_price_cents);
