# Security Policy

## Supported versions
Only the latest `main` branch receives security fixes.

## Reporting a vulnerability
Please **do not** open a public issue. Use GitHub's private vulnerability reporting
("Security" tab → "Report a vulnerability") at https://github.com/aliceinchainsz-hue/zentra-inventory/security,
or write to the security contact (GitHub private vulnerability reporting) (set before publishing; see docs/PUBLISHING.md). Include steps to
reproduce, affected versions and impact. We aim to acknowledge within 7 days.

## Hardening notes
- Secrets (database, marketplace API keys) are read from environment variables or the
  encrypted credential vault; never commit `.env` files.
- Marketplace writes and order ingestion are disabled unless explicitly enabled.
- Sessions use HTTP-only cookies with CSRF protection; set `SESSION_COOKIE_SECURE=true`
  behind HTTPS.
- Run the API on loopback or behind a reverse proxy; restrict `ALLOWED_ORIGINS`.
