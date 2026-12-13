-- Isolated synthetic database only. The runner validates its exact name before this statement.
CREATE TABLE zentra_synthetic_environment (
 singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
 format integer NOT NULL CHECK (format = 1),
 scope text NOT NULL CHECK (scope = 'isolated-synthetic'),
 database_name text NOT NULL CHECK (database_name = 'zentra_synthetic_preview_v1'),
 environment_id uuid NOT NULL,
 seed_status text NOT NULL CHECK (seed_status IN ('unseeded', 'seeding', 'ready', 'failed')),
 migration_digest text NOT NULL,
 seed_manifest jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
