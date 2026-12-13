// In-memory UI ownership only. Authentication and permissions remain server-authoritative.
export type LegacySessionStamp = Readonly<{ scope: string; generation: number }>;
export type LegacySessionLifetime = {
  begin: (scope: string) => LegacySessionStamp;
  invalidate: () => void;
  capture: () => LegacySessionStamp | null;
  generation: () => number;
  owns: (stamp: LegacySessionStamp | null | undefined) => boolean;
};

export function createLegacySessionLifetime(): LegacySessionLifetime {
  let generation = 0;
  let current: LegacySessionStamp | null = null;
  return {
    begin(scope) {
      current = Object.freeze({ scope, generation: ++generation });
      return current;
    },
    invalidate() { ++generation; current = null; },
    capture: () => current,
    generation: () => generation,
    // Object identity also rejects a copied stamp; A → B → A never reuses ownership.
    owns: stamp => !!current && stamp === current,
  };
}

export type LegacyDialogCapture<T> = Readonly<{ session: LegacySessionStamp; value: T }>;
export function captureLegacyDialog<T>(lifetime: LegacySessionLifetime, value: T): LegacyDialogCapture<T> | null {
  const session = lifetime.capture();
  return session ? Object.freeze({ session, value }) : null;
}
export function ownsLegacyDialog<T>(lifetime: LegacySessionLifetime, captured: LegacyDialogCapture<T> | null, current: LegacyDialogCapture<T> | null): boolean {
  return !!captured && captured === current && lifetime.owns(captured.session);
}
