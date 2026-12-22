# Windows local startup and safe upgrading

This is a source release, not a Windows installer. Use Node 24, npm and PostgreSQL on this computer. For a fresh local instance, use a blank PostgreSQL database and the [setup guide](../README.md#quick-start).

For a compiled console, select unused loopback ports and configure `apps/api/.env` in the **new** copy: set `HOST=127.0.0.1`, `PORT`, `DATABASE_URL`, `ALLOWED_ORIGINS` and the private `SETUP_TOKEN_FILE`. Set the console origin and its API URL to the same ports at build and startup. Leave marketplace credentials unset and write/ingestion flags false.

For example, with API 4100 and console 3000, build and run from the source root:

```powershell
npm.cmd ci
$env:NEXT_PUBLIC_API_URL = 'http://127.0.0.1:4100/api'
npm.cmd run build
node .\apps\api\dist\main.js
```

With the API running, use a second terminal at the source root:

```powershell
$env:NEXT_PUBLIC_API_URL = 'http://127.0.0.1:4100/api'
Push-Location .\apps\console
try { node ..\..\node_modules\next\dist\bin\next start --hostname 127.0.0.1 --port 3000 } finally { Pop-Location }
```

Open the console at http://127.0.0.1:3000. Create your own first administrator on a blank profile using the private setup token. Do not embed a token, password or database dump in a launcher or source folder.

For an existing installation, keep the previous executables, profile, media, dedicated PostgreSQL data directory and its service/ports in place. Back up and verify an isolated restore before considering a switch. The optional native backup and restore tooling expects PostgreSQL 18 and a compatible profile; recovery deliberately clears sessions and pauses activation. v0.3.2 adds no schema migration.
