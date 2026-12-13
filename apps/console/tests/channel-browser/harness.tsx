import { StrictMode, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ProductChannelFields } from '../../app/product-channel-fields';
import type { ProductChannelDraft, ProductChannelValidation, ProductChannelVariant } from '../../lib/product-channel-fields';
import { channelVariants, filledChannelDraft } from '../product-channel-fixture';
import '../../app/globals.css';
declare global { interface Window { __channelConfig?: { resume?: boolean; disabled?: boolean }; __channelHarness: { changeVariant: (patch: Partial<ProductChannelVariant>) => void; expire: () => void } } }
function Harness() {
  const [variants, setVariants] = useState(channelVariants), [value, setValue] = useState<ProductChannelDraft | null>(() => window.__channelConfig?.resume ? filledChannelDraft() : null), [proof, setProof] = useState<ProductChannelValidation | null>(null), [admitted, setAdmitted] = useState(true), [unauthorized, setUnauthorized] = useState(0);
  const active = useRef(admitted); active.current = admitted;
  window.__channelHarness = { changeVariant: patch => setVariants(rows => rows.map((row, index) => index === 1 ? { ...row, ...patch } : row)), expire: () => setAdmitted(false) };
  return <main style={{ padding: 20 }}><h1>Sentetik kategori alanları</h1><ProductChannelFields variants={variants} value={value} onChange={setValue} onValidated={setProof} disabled={!!window.__channelConfig?.disabled} isCurrent={() => active.current} onUnauthorized={() => setUnauthorized(number => number + 1)}/><pre data-testid="raw-draft">{JSON.stringify(value)}</pre><pre data-testid="validation">{JSON.stringify(proof)}</pre><p data-testid="unauthorized">{unauthorized}</p></main>;
}
createRoot(document.getElementById('root')!).render(<StrictMode><Harness/></StrictMode>);
