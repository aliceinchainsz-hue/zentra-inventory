-- Explicit trusted provisioning, not automatic credential discovery. No account
-- or secret is seeded. One immutable provider/account/environment per firm DB.
CREATE TABLE inventory_integrations (
 provider text PRIMARY KEY CHECK(provider='trendyol'),
 company_id uuid NOT NULL REFERENCES inventory_company(id),
 environment text NOT NULL CHECK(environment IN ('stage','production')),
 seller_id text NOT NULL CHECK(seller_id ~ '^[1-9][0-9]{0,18}$'),
 UNIQUE(provider,company_id,environment,seller_id)
);
CREATE TRIGGER inventory_integration_immutable BEFORE UPDATE OR DELETE ON inventory_integrations
 FOR EACH ROW EXECUTE FUNCTION prevent_inventory_company_change();
CREATE TRIGGER inventory_integration_no_truncate BEFORE TRUNCATE ON inventory_integrations
 FOR EACH STATEMENT EXECUTE FUNCTION prevent_inventory_company_change();
