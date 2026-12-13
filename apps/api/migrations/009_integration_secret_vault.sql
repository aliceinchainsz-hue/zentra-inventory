-- Provider credentials are encrypted envelopes, never plaintext or audit detail.
-- The encryption key is supplied separately by the deployment owner.
CREATE TABLE integration_secret_vault (
 provider text PRIMARY KEY CHECK (provider='trendyol'),
 company_id uuid NOT NULL,
 environment text NOT NULL CHECK(environment IN ('stage','production')),
 seller_id text NOT NULL,
 project_id text NOT NULL CHECK(project_id='zentra-inventory'),
 version integer NOT NULL DEFAULT 0 CHECK(version>=0),
 key_id text,
 nonce bytea,
 ciphertext bytea,
 auth_tag bytea,
 updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(provider,company_id,environment,seller_id) REFERENCES inventory_integrations(provider,company_id,environment,seller_id),
 CHECK ((key_id IS NULL AND nonce IS NULL AND ciphertext IS NULL AND auth_tag IS NULL)
     OR (key_id IS NOT NULL AND nonce IS NOT NULL AND ciphertext IS NOT NULL AND auth_tag IS NOT NULL AND key_id ~ '^[a-zA-Z0-9_-]{1,64}$' AND octet_length(nonce)=12 AND octet_length(ciphertext) BETWEEN 1 AND 4096 AND octet_length(auth_tag)=16))
);
CREATE TABLE integration_secret_challenges (
 id uuid PRIMARY KEY,
 provider text NOT NULL CHECK(provider='trendyol'),
 company_id uuid NOT NULL,
 environment text NOT NULL CHECK(environment IN ('stage','production')),
 seller_id text NOT NULL,
 actor_id uuid NOT NULL REFERENCES users(id),
 base_version integer NOT NULL CHECK(base_version>=0),
 action text NOT NULL CHECK(action IN ('store','revoke')),
 state text NOT NULL DEFAULT 'prepared' CHECK(state IN ('prepared','stored','revoked','cancelled','superseded')),
 expires_at timestamptz NOT NULL,
 intent_mac bytea CHECK(intent_mac IS NULL OR octet_length(intent_mac)=32),
 intent_key_id text CHECK(intent_key_id IS NULL OR intent_key_id ~ '^[a-zA-Z0-9_-]{1,64}$'),
 receipt jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(provider,company_id,environment,seller_id) REFERENCES inventory_integrations(provider,company_id,environment,seller_id)
);
CREATE INDEX integration_secret_challenge_owner ON integration_secret_challenges(actor_id,provider,created_at);
