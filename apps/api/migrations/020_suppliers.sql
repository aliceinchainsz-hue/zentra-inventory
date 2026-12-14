-- Supplier master data. Forward-only and additive: no column is dropped or renamed.
-- inventory_variant_details.supplier (free text) stays: CSV/XLSX export and older clients keep using names.
-- supplier_id links a variant to a supplier record whenever the text matches a supplier name
-- (trimmed, case-insensitive); a trigger keeps the link in step with the text on every write path.
CREATE TABLE inventory_suppliers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 200 AND name=btrim(name)),
 name_key text GENERATED ALWAYS AS (lower(name)) STORED,
 note text NOT NULL DEFAULT '' CHECK(length(note)<=500),
 active boolean NOT NULL DEFAULT true,
 version integer NOT NULL DEFAULT 1 CHECK(version>0),
 updated_by uuid REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX inventory_suppliers_name_key ON inventory_suppliers(name_key);
ALTER TABLE inventory_variant_details ADD COLUMN supplier_id uuid REFERENCES inventory_suppliers(id);
CREATE INDEX inventory_variant_details_supplier ON inventory_variant_details(supplier_id);

-- Backfill: one supplier per distinct non-empty name (trimmed, case-insensitive; the first spelling in sort order wins).
INSERT INTO inventory_suppliers(name)
 SELECT min(btrim(supplier)) FROM inventory_variant_details WHERE btrim(supplier)<>'' GROUP BY lower(btrim(supplier))
 ON CONFLICT (name_key) DO NOTHING;

CREATE FUNCTION inventory_details_link_supplier() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 NEW.supplier_id := (SELECT s.id FROM inventory_suppliers s WHERE s.name_key=lower(btrim(NEW.supplier)));
 RETURN NEW;
END $$;
CREATE TRIGGER inventory_details_link_supplier BEFORE INSERT OR UPDATE OF supplier,supplier_id ON inventory_variant_details
 FOR EACH ROW EXECUTE FUNCTION inventory_details_link_supplier();

-- Link existing rows (derived column only: details text, version and audit history are unchanged).
UPDATE inventory_variant_details SET supplier=supplier WHERE btrim(supplier)<>'';
