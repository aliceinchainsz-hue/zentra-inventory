import { StrictMode, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ProductBulkEditor } from '../../app/product-bulk-editor';
import { setCsrf } from '../../lib/api';
import '../../app/globals.css';

const companyId = '11111111-1111-4111-8111-111111111111', actorId = '22222222-2222-4222-8222-222222222222';
const ids = ['33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444'];
type Admission = { companyId: string; actorId: string; role: string; canEditCatalog: boolean; canEditPrice: boolean };
type Config = Partial<Admission> & { productIds?: string[] };
declare global { interface Window { __bulkConfig?: Config; __bulkHarness: { changeOwner: (patch: Config) => void; replaceFrozenIds: (ids: string[]) => void; unmount: () => void } } }
function Harness() {
  const config = window.__bulkConfig || {}, [admission, setAdmission] = useState<Admission>({ companyId, actorId, role: 'admin', canEditCatalog: true, canEditPrice: true, ...config });
  const current = useRef(admission); current.current = admission;
  const [opened, setOpened] = useState<{ admission: Admission; ids: string[] } | null>(() => ({ admission, ids: config.productIds ?? ids }));
  const [changed, setChanged] = useState(0), [unauthorized, setUnauthorized] = useState(0);
  window.__bulkHarness = { changeOwner: patch => setAdmission(value => ({ ...value, ...patch })), replaceFrozenIds: next => setOpened(value => value ? { ...value, ids: next } : null), unmount: () => setOpened(null) };
  return <main style={{ padding: 20 }}><h1>Sentetik toplu düzenleme doğrulaması</h1><p data-testid="changed-count">{changed}</p><p data-testid="unauthorized-count">{unauthorized}</p><button onClick={() => setOpened({ admission, ids: config.productIds ?? ids })}>Toplu düzenlemeyi aç</button>{opened && <ProductBulkEditor companyId={opened.admission.companyId} actorId={opened.admission.actorId} scope={`${opened.admission.actorId}:${opened.admission.role}`} productIds={opened.ids} canEditCatalog={opened.admission.canEditCatalog} canEditPrice={opened.admission.canEditPrice} isCurrent={() => current.current === opened.admission} onUnauthorized={() => setUnauthorized(value => value + 1)} onChanged={async () => { setChanged(value => value + 1); }} onClose={() => setOpened(null)}/>}</main>;
}
setCsrf('synthetic-bulk-csrf');
createRoot(document.getElementById('root')!).render(<StrictMode><Harness/></StrictMode>);
