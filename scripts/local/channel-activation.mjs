/** Configuration preparation only. This module neither writes profiles nor
 * grants access. Actual activation requires the user's separate approval.
 */
export function channelActivation(profile,{websiteApproved=false}={}) {
  const raw = profile.channelRuntimeActivation;
  if (raw === undefined) {
    if (profile.closedPreview !== true && !(websiteApproved===true&&profile.closedPreview===false)) throw new Error('LOCAL_CLOSED_PREVIEW_OR_APPROVED_ACTIVATION_REQUIRED');
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !['approved','environment','sellerId','productionProviderConfirmed','productionWritesApproved'].includes(key))) throw new Error('CHANNEL_ACTIVATION_INVALID');
  if (raw.approved !== true || profile.closedPreview !== false || !profile.https || !['stage','production'].includes(raw.environment) || typeof raw.sellerId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(raw.sellerId)) throw new Error('CHANNEL_ACTIVATION_INVALID');
  for (const key of ['productionProviderConfirmed','productionWritesApproved']) if (raw[key] !== undefined && typeof raw[key] !== 'boolean') throw new Error('CHANNEL_ACTIVATION_INVALID');
  if (raw.productionWritesApproved === true && (raw.environment !== 'production' || raw.productionProviderConfirmed !== true)) throw new Error('SEPARATE_PRODUCTION_CONFIRMATION_REQUIRED');
  if (profile.storeContact?.mode === 'test-checkout') throw new Error('TEST_CHECKOUT_CANNOT_SHARE_LIVE_CHANNEL_PROFILE');
  return { ...raw };
}
export function contactEnvironment(raw) {
  if (raw === undefined) return { ZENTRA_CONTACT_MODE: 'disabled' };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !['mode','number','publicBaseUrl'].includes(key)) || !['disabled','whatsapp'].includes(raw.mode)) throw new Error('LOCAL_CONTACT_CONFIGURATION_INVALID');
  const number = typeof raw.number === 'string' ? raw.number.replace(/^\+/, '') : undefined;
  if (raw.number !== undefined && typeof raw.number !== 'string') throw new Error('LOCAL_WHATSAPP_NUMBER_INVALID');
  if (number !== undefined && !/^[1-9][0-9]{7,14}$/.test(number) || raw.mode === 'whatsapp' && !number) throw new Error('LOCAL_WHATSAPP_NUMBER_INVALID');
  if (raw.publicBaseUrl !== undefined && typeof raw.publicBaseUrl !== 'string') throw new Error('LOCAL_PUBLIC_SITE_URL_INVALID');
  // The API's pure store-contact policy performs the full public URL validation
  // before listening. No local URL is manufactured when it is absent.
  return { ZENTRA_CONTACT_MODE: raw.mode, ...(number ? { ZENTRA_WHATSAPP_NUMBER: number } : {}), ...(raw.publicBaseUrl ? { ZENTRA_PUBLIC_SITE_URL: raw.publicBaseUrl } : {}) };
}
