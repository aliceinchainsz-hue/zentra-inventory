-- No account, credential or grant is seeded. Enabling this capability requires
-- an explicit authenticated administrator action after trusted account binding.
ALTER TABLE channel_listings ADD COLUMN observed_content jsonb;
ALTER TABLE channel_listings ADD COLUMN observed_content_at timestamptz;

CREATE TABLE integration_runtime_settings (
 provider text PRIMARY KEY CHECK(provider='trendyol'),
 company_id uuid NOT NULL,
 environment text NOT NULL CHECK(environment IN ('stage','production')),
 seller_id text NOT NULL,
 version integer NOT NULL DEFAULT 1 CHECK(version>0),
 reads_enabled boolean NOT NULL DEFAULT false,
 writes_enabled boolean NOT NULL DEFAULT false,
 orders_enabled boolean NOT NULL DEFAULT false,
 paused boolean NOT NULL DEFAULT true,
 authorized_by uuid NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(provider,company_id,environment,seller_id)
   REFERENCES inventory_integrations(provider,company_id,environment,seller_id),
 CHECK(NOT writes_enabled OR reads_enabled),
 CHECK(NOT orders_enabled OR reads_enabled)
);
