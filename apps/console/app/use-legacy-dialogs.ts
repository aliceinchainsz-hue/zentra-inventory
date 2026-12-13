// Session-owned setters for the legacy product, variant, correction, stock and mapping dialogs.
import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { Product } from '../lib/domain';
import { captureLegacyDialog, type LegacyDialogCapture, type LegacySessionLifetime } from '../lib/legacy-session';
import type { VariantCorrectionTarget } from './variant-correction';
import type { LegacyMappingDialog, LegacyProductDialog, LegacyStockDialog, View } from './page-model';

export function useLegacyDialogSetters({ productFocus, ownsRenderSession, legacyLifetime, legacyDialogs, setProductCapture, setVariantCapture, correctionFocus, setCorrectionCapture, setStockCapture, setMappingCapture }: {
  productFocus: RefObject<{ capture: LegacyDialogCapture<LegacyProductDialog>; productId: string; view: View; search: string; focusAtClose: Element | null; } | null>;
  ownsRenderSession: () => boolean;
  legacyLifetime: LegacySessionLifetime;
  legacyDialogs: RefObject<{ product: LegacyDialogCapture<LegacyProductDialog> | null; variant: LegacyDialogCapture<Product> | null; stock: LegacyDialogCapture<LegacyStockDialog> | null; mapping: LegacyDialogCapture<LegacyMappingDialog> | null; correction: LegacyDialogCapture<VariantCorrectionTarget> | null; }>;
  setProductCapture: Dispatch<SetStateAction<LegacyDialogCapture<LegacyProductDialog> | null>>;
  setVariantCapture: Dispatch<SetStateAction<LegacyDialogCapture<Product> | null>>;
  correctionFocus: RefObject<{ capture: LegacyDialogCapture<VariantCorrectionTarget>; variantId: string; view: View; search: string; focusAtClose: Element | null; } | null>;
  setCorrectionCapture: Dispatch<SetStateAction<LegacyDialogCapture<VariantCorrectionTarget> | null>>;
  setStockCapture: Dispatch<SetStateAction<LegacyDialogCapture<LegacyStockDialog> | null>>;
  setMappingCapture: Dispatch<SetStateAction<LegacyDialogCapture<LegacyMappingDialog> | null>>;
}) {
  function setProductDialog(value: LegacyProductDialog | null) {
    if (value !== null) productFocus.current = null;
    if (!ownsRenderSession()) return;
    const captured = value === null ? null : captureLegacyDialog(legacyLifetime, value);
    legacyDialogs.current.product = captured; setProductCapture(captured);
  }
  function setVariantDialog(value: Product | null) {
    if (!ownsRenderSession()) return;
    const captured = value === null ? null : captureLegacyDialog(legacyLifetime, value);
    legacyDialogs.current.variant = captured; setVariantCapture(captured);
  }
  function setCorrectionDialog(value: VariantCorrectionTarget | null) {
    if (!ownsRenderSession()) return;
    if (value !== null) correctionFocus.current = null;
    const captured = value === null ? null : captureLegacyDialog(legacyLifetime, value);
    legacyDialogs.current.correction = captured; setCorrectionCapture(captured);
  }
  function setStockDialog(value: LegacyStockDialog | null) {
    if (!ownsRenderSession()) return;
    const captured = value === null ? null : captureLegacyDialog(legacyLifetime, value);
    legacyDialogs.current.stock = captured; setStockCapture(captured);
  }
  function setMappingDialog(value: LegacyMappingDialog | null) {
    if (!ownsRenderSession()) return;
    const captured = value === null ? null : captureLegacyDialog(legacyLifetime, value);
    legacyDialogs.current.mapping = captured; setMappingCapture(captured);
  }
  return { setProductDialog, setVariantDialog, setCorrectionDialog, setStockDialog, setMappingDialog };
}
