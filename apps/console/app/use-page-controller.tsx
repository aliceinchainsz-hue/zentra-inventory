'use client';

// State, session lifetime, reads and mutations behind the console page. Extracted verbatim from page.tsx;
// the page only renders what this hook returns.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, setCsrf } from '../lib/api';
import { Dashboard, Movement, Product, Settings, SyncJob, Variant } from '../lib/domain';
import { useStaffList } from './staff-lists';
import { useStockHistorySelection } from './stock-history';
import { channelStatusBadge, type ChannelReadState } from '../lib/channel-observation';
import { emptyProductFilters, type ProductFilters } from '../lib/product-filters';
import type { PublicationChoice } from '../lib/product-draft';
import { type VariantCorrectionTarget } from './variant-correction';
import { priceScope, type PriceSelection } from '../lib/price-contract';
import { receiptHistoryId, receiptHistoryScope, type ReceiptHistorySelection } from '../lib/receipt-history';
import { completeOperation, isRecoverableMutation, operationKey, operationSignature } from '../lib/mutation-journal';
import { captureLegacyDialog, createLegacySessionLifetime, ownsLegacyDialog, type LegacyDialogCapture, type LegacySessionStamp } from '../lib/legacy-session';
import { canRetrySyncJob, sendingSyncRetry, syncJobId, syncRetryAcknowledgement, syncRetryFailure, type SyncRetryResult } from '../lib/sync-jobs';
import { type ExternalDraftLeaveGuard } from './external-drafts';
import { usePriceFocusReturn, useEditFocusReturn } from './use-focus-return';
import { useLegacyDialogSetters } from './use-legacy-dialogs';
import { useSessionMutations, useSessionReads } from './use-session-actions';
import { BootstrapSnapshot, JobRetryCapture, LegacyMappingDialog, LegacyProductDialog, LegacyStockDialog, Session, View } from './page-model';

export function usePageController() {
  const [session, setSession] = useState<Session | null>(null);
  const [auth, setAuth] = useState<'loading' | 'login' | 'setup' | 'error'>('loading');
  const [view, setView] = useState<View>('overview');
  const externalLeaveGuard = useRef<ExternalDraftLeaveGuard | null>(null);
  const registerExternalLeaveGuard = useCallback((guard: ExternalDraftLeaveGuard) => {
    externalLeaveGuard.current = guard;
    return () => { if (externalLeaveGuard.current === guard) externalLeaveGuard.current = null; };
  }, []);
  const publicationGuard=useRef(false),operationsGuard=useRef(false);
  const runtimeGuard=useRef(false),queueGuard=useRef(false);
  const [runtimeHeld,setRuntimeHeld]=useState(false),[queueHeld,setQueueHeld]=useState(false);
  const [channelPanels,setChannelPanels]=useState<{owner:LegacySessionStamp|null;runtime:boolean;queue:boolean}>({owner:null,runtime:false,queue:false});
  const [publicationHeld,setPublicationHeld]=useState(false),[operationsHeld,setOperationsHeld]=useState(false);
  const allowExternalLeave = () => {if(publicationGuard.current||operationsGuard.current||runtimeGuard.current||queueGuard.current){setNotice('Önce korunan işlemin sonucunu kontrol edin. Gönderilmiş veya belirsiz işlem kaydı silinmedi.');return false;}return externalLeaveGuard.current?.() ?? true;};
  const [companyAdmission,setCompanyAdmission]=useState<{session:LegacySessionStamp;id:string;managed?:boolean}|null>(null);
  const [productFilters,setProductFilters]=useState<ProductFilters>(emptyProductFilters);
  const [catalogSelection,setCatalogSelection]=useState<{owner:LegacySessionStamp|null;ids:string[]}>({owner:null,ids:[]});
  const [publicationRequest,setPublicationRequest]=useState<{id:string;publication:PublicationChoice;serial:number}|undefined>();
  const [failureExportOwner,setFailureExportOwner]=useState<LegacySessionStamp|null>(null);
  const [comparisonSelection,setComparisonSelection]=useState<{owner:LegacySessionStamp;product:Product;variant:Variant}|null>(null);
  const [channelContentSelection,setChannelContentSelection]=useState<{owner:LegacySessionStamp;product:Product}|null>(null);
  const [bulkProductSelection,setBulkProductSelection]=useState<{owner:LegacySessionStamp;ids:string[]}|null>(null);
  const [requestedOrder, setRequestedOrder] = useState<{ id: string; scope: string } | null>(null);
  const [requestedReceipt, setRequestedReceipt] = useState<ReceiptHistorySelection | null>(null);
  const [priceDialog, setPriceDialog] = useState<PriceSelection | null>(null);
  const priceFocus = useRef<{ scope: string; actorId: string; productId: string; variantId: string; view: View; search: string; focusAtClose: Element | null } | null>(null);
  const productFocus = useRef<{ capture: LegacyDialogCapture<LegacyProductDialog>; productId: string; view: View; search: string; focusAtClose: Element | null } | null>(null);
  const [listRevision, setListRevision] = useState(0);
  const [bootstrapSnapshot, setBootstrapSnapshot] = useState<BootstrapSnapshot | null>(null);
  const [bootstrapReadState,setBootstrapReadState]=useState<ChannelReadState>('idle'),[observationClock,setObservationClock]=useState(()=>Date.now());
  useEffect(()=>{const timer=setInterval(()=>setObservationClock(Date.now()),15000);return()=>clearInterval(timer);},[]);
  const acceptedBootstrap = useRef<BootstrapSnapshot | null>(null);
  const jobRetryCaptures = useRef(new Map<string, JobRetryCapture>());
  const [jobRetryResults, setJobRetryResults] = useState<Record<string, SyncRetryResult>>({});
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [search, setSearch] = useState('');
  const legacyLifetime = useRef(createLegacySessionLifetime()).current;
  const [productCapture, setProductCapture] = useState<LegacyDialogCapture<LegacyProductDialog> | null>(null);
  const [variantCapture, setVariantCapture] = useState<LegacyDialogCapture<Product> | null>(null);
  const [correctionCapture, setCorrectionCapture] = useState<LegacyDialogCapture<VariantCorrectionTarget> | null>(null);
  const correctionFocus = useRef<{ capture: LegacyDialogCapture<VariantCorrectionTarget>; variantId: string; view: View; search: string; focusAtClose: Element | null } | null>(null);
  const [stockCapture, setStockCapture] = useState<LegacyDialogCapture<LegacyStockDialog> | null>(null);
  const [mappingCapture, setMappingCapture] = useState<LegacyDialogCapture<LegacyMappingDialog> | null>(null);
  const legacyDialogs = useRef<{ product: typeof productCapture; variant: typeof variantCapture; stock: typeof stockCapture; mapping: typeof mappingCapture; correction: typeof correctionCapture }>({ product: null, variant: null, stock: null, mapping: null, correction: null });
  const [expanded, setExpanded] = useState<string | null>(null);
  const mutationInFlight = useRef<{ session: LegacySessionStamp } | null>(null);
  const refreshGeneration = useRef(0);
  const isAdmin = session?.user.role.toLowerCase() === 'admin';
  const capability=(name:'catalog.edit'|'price.edit'|'stock.adjust'|'channel.publish')=>!!session&&(session.user.capabilities!==undefined?(Array.isArray(session.user.capabilities)&&session.user.capabilities.includes(name)):isAdmin||(session.user.role.toLowerCase()==='operator'&&name!=='stock.adjust'));
  const canEditCatalog=capability('catalog.edit'),canEditPrice=capability('price.edit'),canAdjustStock=capability('stock.adjust'),canPublish=capability('channel.publish');
  const clearLegacyDialogs = useCallback(() => {
    legacyDialogs.current = { product: null, variant: null, stock: null, mapping: null, correction: null };
    setProductCapture(null); setVariantCapture(null); setStockCapture(null); setMappingCapture(null); setCorrectionCapture(null); correctionFocus.current = null;
  }, []);
  const retireBootstrap = useCallback(() => {
    setBootstrapReadState('idle');
    acceptedBootstrap.current = null; setBootstrapSnapshot(null);
    jobRetryCaptures.current.clear(); setJobRetryResults({});
  }, []);
  const expireSession = useCallback(() => {
    externalLeaveGuard.current = null;publicationGuard.current=false;operationsGuard.current=false;runtimeGuard.current=false;queueGuard.current=false;setPublicationHeld(false);setOperationsHeld(false);setRuntimeHeld(false);setQueueHeld(false);setCompanyAdmission(null);
    legacyLifetime.invalidate(); retireBootstrap(); clearLegacyDialogs(); ++refreshGeneration.current;
    mutationInFlight.current = null; setBusy(false); setLoading(false);
    setSession(null); setCsrf(''); setAuth('login');
  }, [legacyLifetime, retireBootstrap, clearLegacyDialogs]);
  const listScope = session ? `${session.user.id}:${session.user.role.toLowerCase()}` : '';
  const renderSession = legacyLifetime.capture();
  const companyId=companyAdmission&&companyAdmission.session===renderSession&&legacyLifetime.owns(companyAdmission.session)?companyAdmission.id:'';
  const selectedIds=catalogSelection.owner===renderSession?catalogSelection.ids:[];
  const setSelectedIds=(ids:string[])=>{if(ownsRenderSession())setCatalogSelection({owner:renderSession,ids:[...new Set(ids)]});};
  const setChannelContentProduct=(product:Product)=>{if(renderSession&&ownsRenderSession())setChannelContentSelection({owner:renderSession,product});};
  const editPublication=(product:Product)=>{if(!ownsRenderSession()||publicationGuard.current)return;setSelectedIds([product.id]);setPublicationRequest({id:product.id,publication:product.websitePublished?(product.trendyolDesired?'both':'website'):(product.trendyolDesired?'trendyol':'inventory'),serial:Date.now()});requestAnimationFrame(()=>document.querySelector('.publication-panel')?.scrollIntoView({block:'start',behavior:'smooth'}));};
  // An accepted read belongs to this exact admission, including same-account reauthentication.
  const snapshot = bootstrapSnapshot && bootstrapSnapshot === acceptedBootstrap.current && legacyLifetime.owns(bootstrapSnapshot.session) ? bootstrapSnapshot : null;
  const dashboard = snapshot?.dashboard ?? null;
  const jobs = snapshot?.jobs ?? [];
  const settings = snapshot?.settings ?? null;
  const channelBadge=channelStatusBadge(settings?.trendyol,bootstrapReadState,snapshot?.acceptedAt,observationClock);
  const ownsBootstrap = () => !!snapshot && snapshot === acceptedBootstrap.current && legacyLifetime.owns(snapshot.session);
  const ownsRenderSession = () => !!session && !!renderSession && renderSession.scope === listScope && legacyLifetime.owns(renderSession);
  const isProductCurrent = useCallback(() => ownsLegacyDialog(legacyLifetime, productCapture, legacyDialogs.current.product), [legacyLifetime, productCapture]);
  const isVariantCurrent = useCallback(() => ownsLegacyDialog(legacyLifetime, variantCapture, legacyDialogs.current.variant), [legacyLifetime, variantCapture]);
  const isCorrectionCurrent = useCallback(() => ownsLegacyDialog(legacyLifetime, correctionCapture, legacyDialogs.current.correction), [legacyLifetime, correctionCapture]);
  const isStockCurrent = useCallback(() => ownsLegacyDialog(legacyLifetime, stockCapture, legacyDialogs.current.stock), [legacyLifetime, stockCapture]);
  const isMappingCurrent = useCallback(() => ownsLegacyDialog(legacyLifetime, mappingCapture, legacyDialogs.current.mapping), [legacyLifetime, mappingCapture]);
  const expireMappingSession = useCallback(() => { if (isMappingCurrent()) expireSession(); }, [isMappingCurrent, expireSession]);
  const productDialog = isProductCurrent() ? productCapture!.value : null;
  const variantDialog = isVariantCurrent() ? variantCapture!.value : null;
  const correctionDialog = isCorrectionCurrent() ? correctionCapture!.value : null;
  const stockDialog = isStockCurrent() ? stockCapture!.value : null;
  const mappingDialog = isMappingCurrent() ? mappingCapture!.value : null;
  const { setProductDialog, setVariantDialog, setCorrectionDialog, setStockDialog, setMappingDialog } = useLegacyDialogSetters({ productFocus, ownsRenderSession, legacyLifetime, legacyDialogs, setProductCapture, setVariantCapture, correctionFocus, setCorrectionCapture, setStockCapture, setMappingCapture });
  useEffect(() => { setRequestedOrder(null); setRequestedReceipt(null); setPriceDialog(null); priceFocus.current = null; }, [listScope]);
  const productList = useStaffList<Product>({ path: '/products', search, productFilters, scope: listScope, refreshKey: listRevision, enabled: !!session, paused: busy, onUnauthorized: expireSession });
  const movementList = useStaffList<Movement>({ path: '/inventory/movements', scope: listScope, refreshKey: listRevision, enabled: !!session, paused: busy, onUnauthorized: expireSession });
  const products = productList.items;
  useEditFocusReturn({ productDialog, session, renderSession, listScope, view, search, loading, busy, productList, productFocus, legacyDialogs, legacyLifetime, products, correctionDialog, correctionFocus });
  const movements = movementList.items;
  const stockHistory = useStockHistorySelection({ scope: listScope, active: view === 'inventory', busy: busy || loading, productLoading: productList.loading });
  usePriceFocusReturn({ priceDialog, listScope, session, view, search, loading, busy, productList, products, priceFocus });
  const { acceptSession, checkAuth, refresh } = useSessionReads({ legacyLifetime, retireBootstrap, clearLegacyDialogs, refreshGeneration, mutationInFlight, setBusy, setLoading, setSession, setError, setNotice, setAuth, error, setBootstrapReadState, setListRevision, session, dashboard, jobs, settings, acceptedBootstrap, setBootstrapSnapshot, setObservationClock, jobRetryCaptures, setJobRetryResults, expireSession });
  const { mutate, retryJob, logout } = useSessionMutations({ error, publicationGuard, operationsGuard, runtimeGuard, queueGuard, setNotice, renderSession, mutationInFlight, session, ownsRenderSession, legacyLifetime, refreshGeneration, productList, movementList, setBusy, setError, refresh, expireSession, setLoading, snapshot, isAdmin, canPublish, busy, loading, ownsBootstrap, jobs, jobRetryCaptures, setJobRetryResults, allowExternalLeave });
  function openOrder(id: string) { setRequestedOrder({ id, scope: listScope }); setView('orders'); }
  function openReceipt(id: string, trigger: HTMLElement) {
    if (receiptHistoryId(id) && receiptHistoryScope(listScope)) setRequestedReceipt({ id, scope: listScope, trigger });
  }
  const filteredProducts = products;
  const hasCatalogFilters=!!search||Object.values(productFilters).some(value=>value!==''&&value!=='all');
  const variantRows = filteredProducts.flatMap(product => product.variants.map(variant => ({ product, variant })));
  return { session, auth, view, setView, registerExternalLeaveGuard, publicationGuard, operationsGuard, runtimeGuard,
    queueGuard, runtimeHeld, setRuntimeHeld, queueHeld, setQueueHeld, channelPanels, setChannelPanels, publicationHeld,
    setPublicationHeld, operationsHeld, setOperationsHeld, allowExternalLeave, companyAdmission, setCompanyAdmission,
    productFilters, setProductFilters, publicationRequest, failureExportOwner, setFailureExportOwner,
    comparisonSelection, setComparisonSelection, channelContentSelection, setChannelContentSelection,
    bulkProductSelection, setBulkProductSelection, requestedOrder, requestedReceipt, setRequestedReceipt, priceDialog,
    setPriceDialog, priceFocus, productFocus, listRevision, setListRevision, bootstrapReadState, observationClock,
    jobRetryResults, loading, busy, error, setError, notice, setNotice, search, setSearch, productCapture,
    variantCapture, correctionCapture, correctionFocus, stockCapture, mappingCapture, expanded, setExpanded, isAdmin,
    canEditCatalog, canEditPrice, canAdjustStock, canPublish, expireSession, listScope, renderSession, companyId,
    selectedIds, setSelectedIds, setChannelContentProduct, editPublication, snapshot, dashboard, jobs, settings,
    channelBadge, ownsBootstrap, ownsRenderSession, isProductCurrent, isVariantCurrent, isCorrectionCurrent,
    isStockCurrent, isMappingCurrent, expireMappingSession, productDialog, variantDialog, correctionDialog, stockDialog,
    mappingDialog, setProductDialog, setVariantDialog, setCorrectionDialog, setStockDialog, setMappingDialog,
    productList, movementList, products, movements, stockHistory, acceptSession, checkAuth, refresh, mutate, retryJob,
    logout, openOrder, openReceipt, filteredProducts, hasCatalogFilters, variantRows };
}
