import type { Route } from '@playwright/test';

// Exact synthetic read fixture; unknown paths and all writes remain with each
// suite's existing dispatch guard. Company-boundary suites provide their own.
export async function syntheticCompanyProfile(route: Route, apiBase: string, consoleOrigin: string): Promise<boolean> {
  const request=route.request(),url=new URL(request.url()),base=new URL(apiBase);
  if(request.method()!=='GET'||url.origin!==base.origin||url.pathname!==base.pathname+'/company/profile'||url.search)return false;
  await route.fulfill({status:200,json:{productName:'Zentra Inventory',company:{id:'a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd',slug:'default-company',displayName:'Default Company',accountKind:'owner-free'}},headers:{'access-control-allow-origin':consoleOrigin,'access-control-allow-credentials':'true'}});
  return true;
}
