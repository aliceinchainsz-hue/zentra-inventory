ALTER TABLE external_product_drafts
 ADD COLUMN catalogue_completion jsonb NOT NULL DEFAULT '{}',
 ADD COLUMN accepted_product_id uuid REFERENCES products(id),
 ADD COLUMN accepted_variant_id uuid REFERENCES variants(id),
 ADD COLUMN accepted_at timestamptz,
 ADD COLUMN accepted_review_hash text,
 ADD CONSTRAINT draft_acceptance_pair CHECK ((accepted_product_id IS NULL) = (accepted_variant_id IS NULL)),
 ADD CONSTRAINT draft_acceptance_time CHECK ((accepted_product_id IS NULL) = (accepted_at IS NULL));

ALTER TABLE variants
 ADD COLUMN wholesale_price_cents integer CHECK(wholesale_price_cents > 0 AND wholesale_price_cents <= 100000000),
 ADD COLUMN cost_cents integer CHECK(cost_cents >= 0 AND cost_cents <= 100000000);

CREATE TABLE external_read_state (
 provider text PRIMARY KEY CHECK(provider='trendyol'),
 generation bigint NOT NULL DEFAULT 0 CHECK(generation >= 0),
 current_request uuid
);
CREATE TABLE external_read_requests (
 id uuid PRIMARY KEY,
 company_id uuid NOT NULL, provider text NOT NULL DEFAULT 'trendyol',
 environment text NOT NULL, seller_id text NOT NULL,
 query_hash text NOT NULL, generation bigint NOT NULL CHECK(generation > 0),
 status text NOT NULL CHECK(status IN ('reading','applied','cancelled','superseded','failed')),
 result jsonb, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
 expires_at timestamptz NOT NULL DEFAULT now()+interval '30 seconds',
 FOREIGN KEY(provider,company_id,environment,seller_id)
  REFERENCES inventory_integrations(provider,company_id,environment,seller_id)
);
