// Focus return after the legacy product, variant-correction and price dialogs close: focus goes back to the
// row button that opened the dialog when it is still current, otherwise to the active navigation item.
import { useEffect, useRef, type RefObject } from 'react';
import type { Product } from '../lib/domain';
import type { LegacyDialogCapture, LegacySessionLifetime, LegacySessionStamp } from '../lib/legacy-session';
import { priceScope, type PriceSelection } from '../lib/price-contract';
import type { VariantCorrectionTarget } from './variant-correction';
import type { LegacyMappingDialog, LegacyProductDialog, LegacyStockDialog, Session, View } from './page-model';

export function useEditFocusReturn({ productDialog, session, renderSession, listScope, view, search, loading, busy, productList, productFocus, legacyDialogs, legacyLifetime, products, correctionDialog, correctionFocus }: {
  productDialog: LegacyProductDialog | null;
  session: Session | null;
  renderSession: LegacySessionStamp | null;
  listScope: string;
  view: View;
  search: string;
  loading: boolean;
  busy: boolean;
  productList: { loading: boolean };
  productFocus: RefObject<{ capture: LegacyDialogCapture<LegacyProductDialog>; productId: string; view: View; search: string; focusAtClose: Element | null; } | null>;
  legacyDialogs: RefObject<{ product: LegacyDialogCapture<LegacyProductDialog> | null; variant: LegacyDialogCapture<Product> | null; stock: LegacyDialogCapture<LegacyStockDialog> | null; mapping: LegacyDialogCapture<LegacyMappingDialog> | null; correction: LegacyDialogCapture<VariantCorrectionTarget> | null; }>;
  legacyLifetime: LegacySessionLifetime;
  products: Product[];
  correctionDialog: VariantCorrectionTarget | null;
  correctionFocus: RefObject<{ capture: LegacyDialogCapture<VariantCorrectionTarget>; variantId: string; view: View; search: string; focusAtClose: Element | null; } | null>;
}) {
  const productFocusState = useRef({ dialogOpen: !!productDialog, session: renderSession, scope: listScope, view, search, loading, busy, productLoading: productList.loading });
  productFocusState.current = { dialogOpen: !!productDialog, session: renderSession, scope: listScope, view, search, loading, busy, productLoading: productList.loading };
  useEffect(() => {
    const request = productFocus.current;
    if (!request) return;
    const onFocusChange = (event: FocusEvent) => {
      if (productFocus.current === request && event.target !== request.focusAtClose && event.target !== document.body && event.target !== document.documentElement) productFocus.current = null;
    };
    document.addEventListener('focusin', onFocusChange, true);
    const frame = requestAnimationFrame(() => {
      if (productFocus.current !== request) return;
      const latest = productFocusState.current;
      if (latest.dialogOpen || legacyDialogs.current.product !== null || latest.session !== request.capture.session || latest.scope !== request.capture.session.scope || !legacyLifetime.owns(request.capture.session) || request.view !== latest.view || request.search !== latest.search) { productFocus.current = null; return; }
      if (latest.loading || latest.busy || latest.productLoading) return;
      const active = document.activeElement;
      if (active !== request.focusAtClose && active !== document.body && active !== document.documentElement) { productFocus.current = null; return; }
      const available = (button: HTMLButtonElement) => !button.disabled && button.getClientRects().length > 0;
      const live = Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-product-edit]')).find(button => button.dataset.productEdit === request.productId && available(button));
      const recovery = Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-product-edit-pending]')).find(button => button.dataset.productEditPending === request.productId && available(button));
      const fallback = document.querySelector<HTMLButtonElement>('.sidebar nav .nav-item.active');
      productFocus.current = null;
      (live ?? recovery ?? (fallback && available(fallback) ? fallback : null))?.focus({ preventScroll: true });
    });
    return () => { cancelAnimationFrame(frame); document.removeEventListener('focusin', onFocusChange, true); };
  }, [productDialog, renderSession, listScope, view, search, loading, busy, productList.loading, products]);
  const correctionFocusState = useRef({ dialogOpen: !!correctionDialog, session: renderSession, scope: listScope, view, search, loading, busy, productLoading: productList.loading });
  correctionFocusState.current = { dialogOpen: !!correctionDialog, session: renderSession, scope: listScope, view, search, loading, busy, productLoading: productList.loading };
  useEffect(() => {
    const request = correctionFocus.current; if (!request) return;
    const onFocusChange = (event: FocusEvent) => {
      if (correctionFocus.current === request && event.target !== request.focusAtClose && event.target !== document.body && event.target !== document.documentElement) correctionFocus.current = null;
    };
    document.addEventListener('focusin', onFocusChange, true);
    const frame = requestAnimationFrame(() => {
      if (correctionFocus.current !== request) return;
      const latest = correctionFocusState.current;
      if (latest.dialogOpen || legacyDialogs.current.correction !== null || latest.session !== request.capture.session || latest.scope !== request.capture.session.scope || !legacyLifetime.owns(request.capture.session) || request.view !== latest.view || request.search !== latest.search) { correctionFocus.current = null; return; }
      if (latest.loading || latest.busy || latest.productLoading) return;
      const active = document.activeElement;
      if (active !== request.focusAtClose && active !== document.body && active !== document.documentElement) { correctionFocus.current = null; return; }
      const available = (button: HTMLButtonElement) => !button.disabled && button.getClientRects().length > 0;
      const live = Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-variant-correction]')).find(button => button.dataset.variantCorrection === request.variantId && available(button));
      const recovery = Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-variant-correction-pending]')).find(button => button.dataset.variantCorrectionPending === request.variantId && available(button));
      const fallback = document.querySelector<HTMLButtonElement>('.sidebar nav .nav-item.active');
      correctionFocus.current = null; (live ?? recovery ?? (fallback && available(fallback) ? fallback : null))?.focus({ preventScroll: true });
    });
    return () => { cancelAnimationFrame(frame); document.removeEventListener('focusin', onFocusChange, true); };
  }, [correctionDialog, renderSession, listScope, view, search, loading, busy, productList.loading, products]);
}

export function usePriceFocusReturn({ priceDialog, listScope, session, view, search, loading, busy, productList, products, priceFocus }: {
  priceDialog: PriceSelection | null;
  listScope: string;
  session: Session | null;
  view: View;
  search: string;
  loading: boolean;
  busy: boolean;
  productList: { loading: boolean };
  products: Product[];
  priceFocus: RefObject<{ scope: string; actorId: string; productId: string; variantId: string; view: View; search: string; focusAtClose: Element | null; } | null>;
}) {
  const priceFocusState = useRef({ dialogOpen: !!priceDialog, scope: listScope, actorId: session?.user.id, view, search, loading, busy, productLoading: productList.loading, products });
  priceFocusState.current = { dialogOpen: !!priceDialog, scope: listScope, actorId: session?.user.id, view, search, loading, busy, productLoading: productList.loading, products };
  useEffect(() => {
    const request = priceFocus.current;
    if (!request) return;
    const onFocusChange = (event: FocusEvent) => {
      if (priceFocus.current === request && event.target !== request.focusAtClose && event.target !== document.body && event.target !== document.documentElement) priceFocus.current = null;
    };
    document.addEventListener('focusin', onFocusChange, true);
    const frame = requestAnimationFrame(() => {
      if (priceFocus.current !== request) return;
      const latest = priceFocusState.current;
      if (latest.dialogOpen || request.scope !== latest.scope || request.actorId !== latest.actorId || request.view !== latest.view || request.search !== latest.search || !priceScope(latest.scope)) { priceFocus.current = null; return; }
      if (latest.loading || latest.busy || latest.productLoading) return;
      const active = document.activeElement;
      if (active !== request.focusAtClose && active !== document.body && active !== document.documentElement) { priceFocus.current = null; return; }
      const present = latest.products.some(product => product.id === request.productId && product.variants.some(variant => variant.id === request.variantId));
      const live = present ? Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-price-variant]')).find(button => button.dataset.priceVariant === request.variantId && !button.disabled && button.getClientRects().length > 0) : undefined;
      const fallback = document.querySelector<HTMLButtonElement>('.sidebar nav .nav-item.active');
      priceFocus.current = null;
      (live ?? (fallback && !fallback.disabled && fallback.getClientRects().length > 0 ? fallback : null))?.focus({ preventScroll: true });
    });
    return () => { cancelAnimationFrame(frame); document.removeEventListener('focusin', onFocusChange, true); };
  }, [priceDialog, listScope, view, search, loading, busy, productList.loading, products]);
}
