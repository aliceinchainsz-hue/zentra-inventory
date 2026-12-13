-- Observation-only staging. This table cannot allocate physical stock or publish.
CREATE TABLE external_product_drafts (
 id uuid PRIMARY KEY,
 provider text NOT NULL DEFAULT 'trendyol' CHECK(provider='trendyol'),
 company_id uuid NOT NULL REFERENCES inventory_company(id),
 environment text NOT NULL CHECK(environment IN ('stage','production')),
 seller_id text NOT NULL,
 external_content_id text NOT NULL, external_variant_id text NOT NULL,
 barcode text NOT NULL CHECK(length(barcode) BETWEEN 1 AND 40),
 observation jsonb NOT NULL,
 observation_hash text NOT NULL,
 wholesale_price_cents integer CHECK(wholesale_price_cents > 0 AND wholesale_price_cents <= 100000000),
 cost_cents integer CHECK(cost_cents >= 0 AND cost_cents <= 100000000),
 version integer NOT NULL DEFAULT 1 CHECK(version > 0),
 created_at timestamptz NOT NULL DEFAULT now(), observed_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(provider,barcode), UNIQUE(provider,external_content_id,external_variant_id),
 FOREIGN KEY(provider,company_id,environment,seller_id)
  REFERENCES inventory_integrations(provider,company_id,environment,seller_id)
);
CREATE FUNCTION prevent_external_draft_identity_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (NEW.id,NEW.provider,NEW.company_id,NEW.environment,NEW.seller_id,NEW.external_content_id,NEW.external_variant_id,NEW.barcode)
    IS DISTINCT FROM
    (OLD.id,OLD.provider,OLD.company_id,OLD.environment,OLD.seller_id,OLD.external_content_id,OLD.external_variant_id,OLD.barcode) THEN
  RAISE EXCEPTION 'EXTERNAL_DRAFT_IDENTITY_IMMUTABLE';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER external_draft_identity_immutable BEFORE UPDATE ON external_product_drafts
 FOR EACH ROW EXECUTE FUNCTION prevent_external_draft_identity_change();
