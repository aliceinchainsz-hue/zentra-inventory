CREATE TABLE external_orders (
 sale_id uuid PRIMARY KEY REFERENCES sales(id), seller_id text NOT NULL,
 order_number text NOT NULL, last_modified bigint, order_date bigint,
 UNIQUE(seller_id,order_number)
);
CREATE TABLE external_packages (
 seller_id text NOT NULL, package_id text NOT NULL, sale_id uuid NOT NULL REFERENCES sales(id),
 status text NOT NULL, created_by text, origin_package_ids jsonb NOT NULL DEFAULT '[]',
 last_modified bigint, line_ids jsonb NOT NULL DEFAULT '[]', updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(seller_id,package_id)
);
CREATE TABLE external_order_lines (
 id uuid PRIMARY KEY, sale_id uuid NOT NULL REFERENCES sales(id), external_line_id text NOT NULL,
 variant_id uuid REFERENCES variants(id), barcode text, observed_quantity integer,
 applied_quantity integer NOT NULL DEFAULT 0 CHECK(applied_quantity>=0),
 awaiting_quantity integer NOT NULL DEFAULT 0 CHECK(awaiting_quantity>=0),
 unit_price_cents integer, status text NOT NULL, last_modified bigint,
 last_package_id text NOT NULL, needs_review boolean NOT NULL DEFAULT false,
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(sale_id,external_line_id)
);
CREATE INDEX external_order_lines_variant ON external_order_lines(variant_id);
CREATE INDEX external_packages_sale ON external_packages(sale_id);
CREATE INDEX inbox_pending_source ON integration_inbox(source,created_at) WHERE status='pending';
