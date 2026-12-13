-- No historical product is admitted. Only the explicit new-product application
-- path inserts this marker; old catalog, quantities and old queues remain intact.
CREATE TABLE managed_products (
 product_id uuid PRIMARY KEY REFERENCES products(id),company_id uuid NOT NULL,
 admitted_by uuid NOT NULL REFERENCES users(id),admitted_at timestamptz NOT NULL DEFAULT now(),
 website_enabled boolean NOT NULL DEFAULT false,trendyol_enabled boolean NOT NULL DEFAULT false,
 revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),environment text CHECK(environment IN ('stage','production')),
 seller_id text,created_batch_id text,provider_created_at timestamptz,provider_approved_at timestamptz,
 content_id bigint,observed_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,quarantined boolean NOT NULL DEFAULT false,last_synced_revision bigint NOT NULL DEFAULT 0,
 CHECK((environment IS NULL)=(seller_id IS NULL))
);
CREATE TABLE managed_channel_jobs (
 id uuid PRIMARY KEY,product_id uuid NOT NULL REFERENCES managed_products(product_id),revision bigint NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','dispatching','polling','verifying','succeeded','blocked','failed','unknown','manual_review','superseded','cancelled')),
 phase text NOT NULL DEFAULT 'prepare',lease_token uuid,lease_until timestamptz,
 dispatch_token uuid,batch_id text,dispatch_kind text,dispatch_payload jsonb,result jsonb,
 attempts integer NOT NULL DEFAULT 0,next_attempt_at timestamptz NOT NULL DEFAULT now(),last_error text,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),UNIQUE(product_id,revision)
);
CREATE UNIQUE INDEX managed_one_active_product ON managed_channel_jobs(product_id) WHERE status IN ('processing','dispatching','polling','verifying','unknown','manual_review');
CREATE TABLE managed_channel_dispatches (
 id uuid PRIMARY KEY,job_id uuid NOT NULL REFERENCES managed_channel_jobs(id),operation text NOT NULL,
 request_hash text NOT NULL,payload jsonb NOT NULL,status text NOT NULL DEFAULT 'prepared',batch_id text,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE managed_order_inbox (
 id uuid PRIMARY KEY,source text NOT NULL,event_key text NOT NULL,payload jsonb NOT NULL,
 status text NOT NULL DEFAULT 'pending',error text,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(source,event_key)
);
CREATE TABLE managed_order_lines (
 seller_id text NOT NULL,order_number text NOT NULL,line_id text NOT NULL,
 sale_id uuid NOT NULL REFERENCES sales(id),external_line_id uuid NOT NULL REFERENCES external_order_lines(id),
 variant_id uuid NOT NULL REFERENCES variants(id),barcode text NOT NULL,
 held_quantity integer NOT NULL DEFAULT 0 CHECK(held_quantity>=0),fulfilled_quantity integer NOT NULL DEFAULT 0 CHECK(fulfilled_quantity>=0),
 observed_quantity integer NOT NULL CHECK(observed_quantity>=0),status text NOT NULL,last_modified bigint NOT NULL,
 needs_review boolean NOT NULL DEFAULT false,PRIMARY KEY(seller_id,order_number,line_id)
);

CREATE FUNCTION queue_managed_product(p_id uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE revision_value bigint;outbound boolean;
BEGIN
 UPDATE managed_products SET revision=revision+1 WHERE product_id=p_id RETURNING revision,(trendyol_enabled OR provider_created_at IS NOT NULL) INTO revision_value,outbound;
 IF FOUND AND outbound THEN
  INSERT INTO managed_channel_jobs(id,product_id,revision) VALUES(gen_random_uuid(),p_id,revision_value);
 END IF;
END $$;
CREATE FUNCTION managed_variant_shared_price() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM managed_products WHERE product_id=NEW.product_id) THEN RETURN NEW; END IF;
 IF TG_OP='UPDATE' AND NEW.barcode IS DISTINCT FROM OLD.barcode THEN
  RAISE EXCEPTION 'Inventory generated managed barcode is permanent' USING ERRCODE='23514';
 END IF;
 IF TG_OP='INSERT' THEN
  NEW.trendyol_price_cents=NEW.price_cents;NEW.trendyol_list_price_cents=NEW.list_price_cents;
 ELSIF (NEW.price_cents,NEW.list_price_cents) IS DISTINCT FROM (OLD.price_cents,OLD.list_price_cents) THEN
  IF (NEW.trendyol_price_cents,NEW.trendyol_list_price_cents) IS DISTINCT FROM (OLD.trendyol_price_cents,OLD.trendyol_list_price_cents)
   AND (NEW.trendyol_price_cents,NEW.trendyol_list_price_cents) IS DISTINCT FROM (NEW.price_cents,NEW.list_price_cents)
   THEN RAISE EXCEPTION 'Managed product channel prices must agree' USING ERRCODE='23514';END IF;
  NEW.trendyol_price_cents=NEW.price_cents;NEW.trendyol_list_price_cents=NEW.list_price_cents;
 ELSIF (NEW.trendyol_price_cents,NEW.trendyol_list_price_cents) IS DISTINCT FROM (OLD.trendyol_price_cents,OLD.trendyol_list_price_cents) THEN
  NEW.price_cents=NEW.trendyol_price_cents;NEW.list_price_cents=NEW.trendyol_list_price_cents;
 END IF;RETURN NEW;
END $$;
CREATE TRIGGER managed_price BEFORE INSERT OR UPDATE ON variants FOR EACH ROW EXECUTE FUNCTION managed_variant_shared_price();
CREATE FUNCTION managed_variant_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND (NEW.sku,NEW.barcode,NEW.options,NEW.price_cents,NEW.list_price_cents,NEW.vat_rate,NEW.origin)
   IS NOT DISTINCT FROM (OLD.sku,OLD.barcode,OLD.options,OLD.price_cents,OLD.list_price_cents,OLD.vat_rate,OLD.origin) THEN RETURN NEW;END IF;
 PERFORM queue_managed_product(NEW.product_id);RETURN NEW;
END $$;
CREATE TRIGGER managed_variant_change AFTER INSERT OR UPDATE ON variants FOR EACH ROW EXECUTE FUNCTION managed_variant_changed();
CREATE FUNCTION managed_product_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM managed_products WHERE product_id=NEW.id) THEN
  IF NEW.website_override<>'{}'::jsonb OR NEW.trendyol_override<>'{}'::jsonb THEN
   RAISE EXCEPTION 'Edit managed product shared content instead of channel overrides' USING ERRCODE='23514';
  END IF;
  UPDATE managed_products SET website_enabled=NEW.website_published,trendyol_enabled=NEW.trendyol_desired WHERE product_id=NEW.id;
  IF (NEW.name,NEW.description,NEW.brand,NEW.category,NEW.model_code,NEW.images,NEW.status,NEW.website_published,NEW.trendyol_desired,NEW.inventory_archived)
   IS DISTINCT FROM (OLD.name,OLD.description,OLD.brand,OLD.category,OLD.model_code,OLD.images,OLD.status,OLD.website_published,OLD.trendyol_desired,OLD.inventory_archived)
   THEN PERFORM queue_managed_product(NEW.id);END IF;
 END IF;RETURN NEW;
END $$;
CREATE TRIGGER managed_product_change AFTER UPDATE ON products FOR EACH ROW EXECUTE FUNCTION managed_product_changed();
CREATE FUNCTION managed_balance_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p_id uuid;
BEGIN
 SELECT product_id INTO p_id FROM variants WHERE id=NEW.variant_id;
 IF EXISTS(SELECT 1 FROM managed_products WHERE product_id=p_id) THEN
  IF NEW.allocated<>0 THEN RAISE EXCEPTION 'Managed shared stock cannot also be allocated' USING ERRCODE='23514';END IF;
  IF TG_OP='INSERT' OR (NEW.balance,NEW.reserved,NEW.safety,NEW.suspended) IS DISTINCT FROM (OLD.balance,OLD.reserved,OLD.safety,OLD.suspended)
   THEN PERFORM queue_managed_product(p_id);END IF;
 END IF;RETURN NEW;
END $$;
CREATE TRIGGER managed_balance_change AFTER INSERT OR UPDATE ON inventory_balances FOR EACH ROW EXECUTE FUNCTION managed_balance_changed();
CREATE FUNCTION managed_mapping_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p_id uuid;
BEGIN
 IF NEW.mapping IS DISTINCT FROM OLD.mapping THEN SELECT product_id INTO p_id FROM variants WHERE id=NEW.variant_id;PERFORM queue_managed_product(p_id);END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER managed_mapping_change AFTER UPDATE ON channel_listings FOR EACH ROW EXECUTE FUNCTION managed_mapping_changed();
