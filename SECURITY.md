# Security Policy

## Supported versions

The active published release series is 0.3.x. Fixes are developed on main and are available in releases only once a new fixed version is published; upgrade to the latest release. Older series are unsupported.

## Reporting a vulnerability

Do not open a public issue. [Report a vulnerability privately](https://github.com/aliceinchainsz-hue/zentra-inventory/security/advisories/new). Include the affected version, impact and reproduction steps with synthetic data. Do not share credentials, backups or real records. We aim to acknowledge reports within 7 days.

## Hardening notes
- Secrets (database, marketplace API keys) are read from environment variables or the
  encrypted credential vault; never commit `.env` files.
- Marketplace writes and order ingestion are disabled unless explicitly enabled.
- Sessions use HTTP-only cookies with CSRF protection; set `SESSION_COOKIE_SECURE=true`
  behind HTTPS.
- Run the API on loopback or behind a reverse proxy; restrict `ALLOWED_ORIGINS`.
