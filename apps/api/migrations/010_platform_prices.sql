ALTER TABLE variants ADD COLUMN trendyol_price_cents integer;
ALTER TABLE variants ADD COLUMN trendyol_list_price_cents integer;
UPDATE variants SET trendyol_price_cents=price_cents,trendyol_list_price_cents=list_price_cents;
ALTER TABLE variants ALTER COLUMN trendyol_price_cents SET NOT NULL;
ALTER TABLE variants ALTER COLUMN trendyol_list_price_cents SET NOT NULL;
ALTER TABLE variants ADD CONSTRAINT variants_trendyol_price_positive CHECK(trendyol_price_cents>0);
ALTER TABLE variants ADD CONSTRAINT variants_trendyol_list_valid CHECK(trendyol_list_price_cents>=trendyol_price_cents);
CREATE FUNCTION initialize_variant_channel_prices() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 NEW.trendyol_price_cents=coalesce(NEW.trendyol_price_cents,NEW.price_cents);
 NEW.trendyol_list_price_cents=coalesce(NEW.trendyol_list_price_cents,NEW.list_price_cents);
 RETURN NEW;
END;
$$;
CREATE TRIGGER variant_channel_prices_on_insert BEFORE INSERT ON variants FOR EACH ROW EXECUTE FUNCTION initialize_variant_channel_prices();
