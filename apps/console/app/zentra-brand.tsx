/* Identical mark and favicon from the public Zentra Hub v0.1.1 release (ec6a72c4). */
export function ZentraMark({ size = 38 }: { size?: number }) {
  return <img className="zentra-mark" src="/zentra-mark.svg" alt="" aria-hidden="true" width={size} height={size}/>;
}

export function ZentraBrand({ tagline = false }: { tagline?: boolean }) {
  return <><ZentraMark/><span className="zentra-brand-text">Zentra Inventory{tagline && <small>YÖNETİM MERKEZİ</small>}</span></>;
}
