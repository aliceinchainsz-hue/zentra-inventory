-- One database belongs to one company. Existing row UUIDs, brands, stocks,
-- sessions, operation keys and histories remain unchanged. This is not shared-DB
-- multi-tenancy. Run and verify on a synthetic/copied development DB first.
CREATE TABLE inventory_company (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 id uuid NOT NULL UNIQUE,
 slug text NOT NULL UNIQUE CHECK(length(slug)>0),
 display_name text NOT NULL CHECK(length(btrim(display_name))>0),
 account_kind text NOT NULL CHECK(account_kind='owner-free')
);
INSERT INTO inventory_company(singleton,id,slug,display_name,account_kind)
 VALUES(true,'a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd','default-company','Default Company','owner-free');
CREATE FUNCTION prevent_inventory_company_change() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN RAISE EXCEPTION 'Firma veritabanı bağı bu sürümde değiştirilemez.'; END;
$$;
CREATE TRIGGER inventory_company_immutable BEFORE UPDATE OR DELETE ON inventory_company
 FOR EACH ROW EXECUTE FUNCTION prevent_inventory_company_change();
CREATE TRIGGER inventory_company_no_truncate BEFORE TRUNCATE ON inventory_company
 FOR EACH STATEMENT EXECUTE FUNCTION prevent_inventory_company_change();
