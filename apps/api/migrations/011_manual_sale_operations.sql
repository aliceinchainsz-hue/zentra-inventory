CREATE TABLE sale_operations (
 sale_id uuid PRIMARY KEY REFERENCES sales(id),
 invoice_number text CHECK(invoice_number IS NULL OR length(btrim(invoice_number)) BETWEEN 1 AND 80), invoice_date date,
 shipping_state text NOT NULL DEFAULT 'not_prepared' CHECK(shipping_state IN ('not_prepared','prepared','shipped','delivered')),
 carrier text CHECK(carrier IS NULL OR length(btrim(carrier)) BETWEEN 1 AND 80),
 tracking_number text CHECK(tracking_number IS NULL OR length(btrim(tracking_number)) BETWEEN 1 AND 120), shipped_date date,
 version integer NOT NULL CHECK(version>0), updated_by uuid NOT NULL REFERENCES users(id), updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK((invoice_number IS NULL)=(invoice_date IS NULL)),
 CHECK(shipping_state NOT IN ('shipped','delivered') OR (carrier IS NOT NULL AND tracking_number IS NOT NULL AND shipped_date IS NOT NULL))
);
