CREATE TABLE users (
 id uuid PRIMARY KEY, email text NOT NULL UNIQUE, name text NOT NULL,
 password_hash text NOT NULL, role text NOT NULL CHECK(role IN ('admin','operator')),
 active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sessions (
 token_hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), csrf_token text NOT NULL,
 expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_expiry ON sessions(expires_at);
CREATE TABLE products (
 id uuid PRIMARY KEY, name text NOT NULL, description text NOT NULL DEFAULT '',
 brand text NOT NULL, category text NOT NULL, model_code text NOT NULL UNIQUE,
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','active','archived')),
 website_published boolean NOT NULL DEFAULT false, trendyol_desired boolean NOT NULL DEFAULT false,
 images jsonb NOT NULL DEFAULT '[]', version integer NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE variants (
 id uuid PRIMARY KEY, product_id uuid NOT NULL REFERENCES products(id), sku text NOT NULL UNIQUE,
 barcode text NOT NULL UNIQUE, options jsonb NOT NULL DEFAULT '{}',
 price_cents integer NOT NULL CHECK(price_cents > 0), list_price_cents integer NOT NULL,
 vat_rate integer NOT NULL CHECK(vat_rate IN (0,1,10,20)), origin text NOT NULL,
 version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(list_price_cents >= price_cents), UNIQUE(product_id, options)
);
CREATE TABLE inventory_balances (
 variant_id uuid PRIMARY KEY REFERENCES variants(id), balance integer NOT NULL DEFAULT 0,
 reserved integer NOT NULL DEFAULT 0 CHECK(reserved >= 0), safety integer NOT NULL DEFAULT 0 CHECK(safety >= 0),
 allocated integer NOT NULL DEFAULT 0 CHECK(allocated >= 0), suspended boolean NOT NULL DEFAULT false,
 version integer NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE inventory_movements (
 id uuid PRIMARY KEY, variant_id uuid NOT NULL REFERENCES variants(id), kind text NOT NULL,
 delta integer NOT NULL, reserved_delta integer NOT NULL DEFAULT 0, allocated_delta integer NOT NULL DEFAULT 0,
 balance_after integer NOT NULL, reference text NOT NULL, reason text NOT NULL,
 actor_id uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(variant_id, kind, reference)
);
CREATE INDEX movements_variant_time ON inventory_movements(variant_id,created_at DESC);
CREATE FUNCTION prevent_ledger_change() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN RAISE EXCEPTION 'Stok hareketleri değiştirilemez; düzeltme hareketi kullanın.'; END;
$$;
CREATE TRIGGER ledger_immutable BEFORE UPDATE OR DELETE ON inventory_movements
 FOR EACH ROW EXECUTE FUNCTION prevent_ledger_change();
CREATE TABLE sales (
 id uuid PRIMARY KEY, channel text NOT NULL CHECK(channel IN ('website','trendyol')),
 external_id text, token_hash text, status text NOT NULL, total_cents integer NOT NULL DEFAULT 0,
 expires_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(channel, external_id)
);
CREATE TABLE sale_lines (
 id uuid PRIMARY KEY, sale_id uuid NOT NULL REFERENCES sales(id), variant_id uuid NOT NULL REFERENCES variants(id),
 quantity integer NOT NULL CHECK(quantity > 0), unit_price_cents integer NOT NULL CHECK(unit_price_cents > 0),
 applied_quantity integer NOT NULL DEFAULT 0, external_line_id text,
 UNIQUE(sale_id,variant_id,external_line_id)
);
CREATE TABLE inventory_reservations (
 id uuid PRIMARY KEY, sale_id uuid NOT NULL REFERENCES sales(id), variant_id uuid NOT NULL REFERENCES variants(id),
 quantity integer NOT NULL CHECK(quantity > 0), status text NOT NULL CHECK(status IN ('active','consumed','released')),
 expires_at timestamptz NOT NULL, UNIQUE(sale_id,variant_id)
);
CREATE TABLE idempotency_records (
 scope text NOT NULL, key text NOT NULL, request_hash text NOT NULL, response jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(scope,key)
);
CREATE TABLE sync_jobs (
 id uuid PRIMARY KEY, channel text NOT NULL DEFAULT 'trendyol', kind text NOT NULL,
 product_id uuid REFERENCES products(id), variant_id uuid REFERENCES variants(id),
 target_version integer NOT NULL, payload jsonb NOT NULL DEFAULT '{}',
 status text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0,
 lease_until timestamptz, lease_token uuid, next_attempt_at timestamptz NOT NULL DEFAULT now(),
 batch_id text, last_error text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_due ON sync_jobs(next_attempt_at) WHERE status IN ('pending','retrying');
CREATE TABLE sync_attempts (
 id uuid PRIMARY KEY, job_id uuid NOT NULL REFERENCES sync_jobs(id), status text NOT NULL,
 detail jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE integration_inbox (
 id uuid PRIMARY KEY, source text NOT NULL, event_key text NOT NULL, payload jsonb NOT NULL,
 status text NOT NULL DEFAULT 'pending', error text, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(source,event_key)
);
CREATE TABLE sync_checkpoints (name text PRIMARY KEY, completed_through timestamptz NOT NULL);
CREATE TABLE channel_listings (
 variant_id uuid PRIMARY KEY REFERENCES variants(id), external_ids jsonb NOT NULL DEFAULT '{}',
 mapping jsonb NOT NULL DEFAULT '{}', observed_state text NOT NULL DEFAULT 'not_connected',
 observed_quantity integer, observed_price_cents integer, verified_at timestamptz
);
CREATE TABLE channel_taxonomy_cache (
 cache_key text PRIMARY KEY, payload jsonb NOT NULL, refreshed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE stock_issues (
 id uuid PRIMARY KEY, variant_id uuid REFERENCES variants(id), reference text NOT NULL,
 kind text NOT NULL, detail text NOT NULL, resolved_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(reference,kind)
);
CREATE TABLE audit_logs (
 id uuid PRIMARY KEY, actor_id uuid REFERENCES users(id), action text NOT NULL,
 entity_id text NOT NULL, detail jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE system_state (key text PRIMARY KEY, value jsonb NOT NULL);
INSERT INTO system_state(key,value) VALUES ('recovery_mode','false'), ('worker_heartbeat','null');
