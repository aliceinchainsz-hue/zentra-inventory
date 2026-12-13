ALTER TABLE sync_jobs ADD COLUMN phase text NOT NULL DEFAULT 'prepare';
ALTER TABLE sync_jobs ADD COLUMN dispatch_token uuid;
ALTER TABLE sync_jobs ADD COLUMN dispatch_payload jsonb;
ALTER TABLE sync_jobs ADD COLUMN dispatched_at timestamptz;
ALTER TABLE sync_jobs ADD COLUMN batch_received_at timestamptz;
ALTER TABLE sync_jobs ADD COLUMN result jsonb;
ALTER TABLE sync_jobs ADD COLUMN finished_at timestamptz;

CREATE TABLE sync_dispatches (
 id uuid PRIMARY KEY, job_id uuid NOT NULL REFERENCES sync_jobs(id),
 lease_token uuid NOT NULL, operation text NOT NULL, request_hash text NOT NULL,
 payload jsonb NOT NULL, status text NOT NULL DEFAULT 'prepared', batch_id text,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sync_dispatch_job ON sync_dispatches(job_id,created_at DESC);
CREATE INDEX sync_jobs_batch_due ON sync_jobs(next_attempt_at) WHERE status IN ('polling','verifying');
CREATE UNIQUE INDEX sync_one_active_product ON sync_jobs(product_id)
 WHERE product_id IS NOT NULL AND status IN ('processing','dispatching','polling','verifying');

CREATE TABLE integration_rate_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 seller_id text NOT NULL, environment text NOT NULL, bucket text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX integration_rate_lookup ON integration_rate_events(seller_id,environment,bucket,created_at);
