# Backup proof contract

`apps/api/src/backup-proof.ts` verifies that a local backup and its isolated restore describe
exactly the same database. Two profiles exist:

1. **Historical profile** (`BACKUP_TABLES`): the original 25-table schema created by migrations
   **001-004 only**. `BACKUP_INPUT_PINS` pins those four migration files plus the backup/restore
   scripts and the source files that write the proven tables. The check `MIGRATION_SET_CHANGED`
   requires the snapshot's migration list to equal the pinned list, so this profile only accepts
   databases created by exactly the four original migrations. This is intentional: the profile
   proves restores of backups taken before migration 005 and must not silently accept a newer schema.
2. **Current profile** (`CURRENT_BACKUP_TABLES`): the closed table inventory of the current
   schema (migrations 001-019). It is used by the current backup/recovery tests
   (`current-backup-proof`, `current-recovery-*`).

Neither profile accepts unknown tables or a mixture of the two schemas.

## Changing a pinned file
Any change to a pinned file (for example `catalog.ts`, `checkout.ts`, `goods-receipts.ts`)
changes its SHA-256. After review run:
```bash
node scripts/update-backup-pins.mjs
```
`apps/api/test/backup-pins.test.ts` fails when a pin is stale. Adding a migration does **not**
change the historical profile; it changes the current profile's migration count, which the
current-backup tests assert explicitly.
