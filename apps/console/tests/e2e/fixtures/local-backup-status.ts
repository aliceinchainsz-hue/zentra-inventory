import type { Route } from '@playwright/test';

// Fully intercepted fixtures model an API without a local filesystem profile.
// Recognize only this read; unknown calls and every mutation remain guarded.
export async function unavailableLocalBackups(route: Route, apiBase: string, pageOrigin: string): Promise<boolean> {
  const request = route.request(), url = new URL(request.url()), base = new URL(apiBase);
  if (request.method() !== 'GET' || url.origin !== base.origin || url.pathname !== base.pathname.replace(/\/$/, '') + '/backups/status' || url.search) return false;
  await route.fulfill({ json: { available: false }, headers: { 'access-control-allow-origin': pageOrigin, 'access-control-allow-credentials': 'true' } });
  return true;
}
