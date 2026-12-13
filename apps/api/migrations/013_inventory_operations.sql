-- Additive only. Existing balances, ledger, users and channel settings are untouched.
ALTER TABLE sales ADD COLUMN manual_source text CHECK(manual_source IS NULL OR manual_source='whatsapp');
CREATE TABLE inventory_variant_details (
 variant_id uuid PRIMARY KEY REFERENCES variants(id),
 location text NOT NULL DEFAULT '' CHECK(length(location)<=120),
 shelf text NOT NULL DEFAULT '' CHECK(length(shelf)<=120),
 critical_quantity integer NOT NULL DEFAULT 0 CHECK(critical_quantity BETWEEN 0 AND 1000000),
 units_per_package integer NOT NULL DEFAULT 1 CHECK(units_per_package BETWEEN 1 AND 1000000),
 packages_per_carton integer NOT NULL DEFAULT 1 CHECK(packages_per_carton BETWEEN 1 AND 1000000),
 supplier text NOT NULL DEFAULT '' CHECK(length(supplier)<=200), purchased_on date,
 unit_cost_cents integer CHECK(unit_cost_cents BETWEEN 0 AND 100000000),
 web_commission_bps integer CHECK(web_commission_bps BETWEEN 0 AND 10000),
 trendyol_commission_bps integer CHECK(trendyol_commission_bps BETWEEN 0 AND 10000),
 discount_cents integer CHECK(discount_cents BETWEEN 0 AND 100000000),
 shipping_cents integer CHECK(shipping_cents BETWEEN 0 AND 100000000),
 version integer NOT NULL CHECK(version>0), updated_by uuid NOT NULL REFERENCES users(id),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE inventory_return_inspections (
 id uuid PRIMARY KEY, sale_id uuid NOT NULL REFERENCES sales(id), variant_id uuid NOT NULL REFERENCES variants(id),
 external_line_id uuid REFERENCES external_order_lines(id),
 parent_inspection_id uuid REFERENCES inventory_return_inspections(id),
 quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 1000000),
 disposition text NOT NULL CHECK(disposition IN ('restock','quarantine')),
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 5 AND 500),
 actor_id uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(parent_inspection_id IS NULL OR disposition='restock')
);
CREATE INDEX inventory_returns_sale_variant ON inventory_return_inspections(sale_id,variant_id);
CREATE INDEX inventory_returns_parent ON inventory_return_inspections(parent_inspection_id);
CREATE TRIGGER inventory_returns_immutable BEFORE UPDATE OR DELETE ON inventory_return_inspections
 FOR EACH ROW EXECUTE FUNCTION prevent_ledger_change();
CREATE TABLE inventory_pick_events (
 id uuid PRIMARY KEY, sale_id uuid NOT NULL REFERENCES sales(id), variant_id uuid NOT NULL REFERENCES variants(id),
 quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 1000000), barcode text NOT NULL,
 actor_id uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX inventory_picks_sale_variant ON inventory_pick_events(sale_id,variant_id);
CREATE TRIGGER inventory_picks_immutable BEFORE UPDATE OR DELETE ON inventory_pick_events
 FOR EACH ROW EXECUTE FUNCTION prevent_ledger_change();
