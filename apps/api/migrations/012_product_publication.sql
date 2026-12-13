ALTER TABLE products ADD COLUMN inventory_archived boolean NOT NULL DEFAULT false;
ALTER TABLE products ADD COLUMN website_override jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(website_override)='object');
ALTER TABLE products ADD COLUMN trendyol_override jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(trendyol_override)='object');
ALTER TABLE products ADD COLUMN trendyol_content_pending boolean NOT NULL DEFAULT false;
ALTER TABLE products ADD COLUMN trendyol_content_fields jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(trendyol_content_fields)='array');
UPDATE products SET inventory_archived=true WHERE status='archived';
CREATE TABLE product_publication_reviews (
 id uuid PRIMARY KEY,actor_id uuid NOT NULL REFERENCES users(id),
 snapshot jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL,
 committed_at timestamptz,operation_id uuid,invalidated_at timestamptz
);
CREATE INDEX product_publication_reviews_actor ON product_publication_reviews(actor_id,created_at DESC);
