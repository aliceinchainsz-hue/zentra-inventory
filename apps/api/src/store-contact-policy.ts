export type ContactMode='disabled'|'whatsapp'|'test-checkout';
export type StoreContactConfiguration={mode:ContactMode;number?:string;publicBaseUrl?:string};
export function publicSiteBase(raw:unknown):string|undefined{
 if(raw===undefined||raw==='')return undefined;
 if(typeof raw!=='string')throw new Error('PUBLIC_SITE_URL_INVALID');
 let url:URL;try{url=new URL(raw);}catch{throw new Error('PUBLIC_SITE_URL_INVALID');}
 const host=url.hostname.toLowerCase().replace(/^\[|\]$/g,'');
 if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||url.pathname!=='/'||host==='localhost'||host.endsWith('.localhost')||host.endsWith('.local')||!host.includes('.')||/^(?:127\.|10\.|0\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)||host.includes(':'))throw new Error('PUBLIC_SITE_URL_INVALID');
 return url.origin;
}
export function readStoreContactConfiguration(env:Record<string,string|undefined>):StoreContactConfiguration{
 const mode=env.ZENTRA_CONTACT_MODE??'disabled';
 if(!['disabled','whatsapp','test-checkout'].includes(mode))throw new Error('CONTACT_MODE_INVALID');
 const raw=env.ZENTRA_WHATSAPP_NUMBER;
 const number=raw?.replace(/^\+/,'');
 if(number!==undefined&&!/^[1-9]\d{7,14}$/.test(number))throw new Error('WHATSAPP_NUMBER_INVALID');
 if(mode==='whatsapp'&&!number)throw new Error('WHATSAPP_NUMBER_REQUIRED');
 return {mode:mode as ContactMode,...(number?{number}:{}),...(env.ZENTRA_PUBLIC_SITE_URL?{publicBaseUrl:publicSiteBase(env.ZENTRA_PUBLIC_SITE_URL)}:{})};
}
export function storeContactPolicy(configuration:StoreContactConfiguration,options:{closedPreview:boolean;production:boolean}){
 const inquiry=configuration.mode==='whatsapp'&&Boolean(configuration.number);
 const checkout=configuration.mode==='test-checkout'&&!options.production&&!options.closedPreview;
 return {contactMode:configuration.mode,contactEnabled:inquiry||checkout,onlinePaymentEnabled:checkout,...(inquiry?{whatsapp:{number:configuration.number!,...(configuration.publicBaseUrl?{publicBaseUrl:configuration.publicBaseUrl}:{})}}:{})};
}
