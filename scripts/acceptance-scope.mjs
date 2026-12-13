export const deferredShowroomTests = Object.freeze(['photo-mesh.spec.ts', 'scene-readiness.spec.ts', 'shop.spec.ts']);
export function browserIgnorePatternsForScope(scope) {
  if (!['full', 'inventory'].includes(scope)) throw new Error('Unknown acceptance scope');
  return scope === 'inventory' ? deferredShowroomTests.map(name => '**/' + name) : [];
}
