-- No grants, account edits or session changes: NULL retains existing role defaults.
ALTER TABLE users ADD COLUMN capability_overrides jsonb;
ALTER TABLE users ADD COLUMN access_version integer NOT NULL DEFAULT 1 CHECK(access_version > 0);
ALTER TABLE users ADD CONSTRAINT user_capability_overrides_valid CHECK (
 capability_overrides IS NULL OR (
  jsonb_typeof(capability_overrides)='object'
  AND (capability_overrides - 'catalog.edit' - 'price.edit' - 'stock.adjust' - 'channel.publish')='{}'::jsonb
  AND (NOT (capability_overrides ? 'catalog.edit') OR jsonb_typeof(capability_overrides->'catalog.edit')='boolean')
  AND (NOT (capability_overrides ? 'price.edit') OR jsonb_typeof(capability_overrides->'price.edit')='boolean')
  AND (NOT (capability_overrides ? 'stock.adjust') OR jsonb_typeof(capability_overrides->'stock.adjust')='boolean')
  AND (NOT (capability_overrides ? 'channel.publish') OR jsonb_typeof(capability_overrides->'channel.publish')='boolean')
 )
);
