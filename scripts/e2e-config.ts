import { isAbsolute, join } from 'node:path'

type E2EApplication = 'store' | 'console'

export function validatedE2EPort(raw: string | undefined, fallback: number, variableName: string): number {
  if (raw !== undefined && !/^[0-9]+$/.test(raw)) {
    throw new Error(`${variableName} must be an integer port from 1 to 65535.`)
  }
  const port = raw === undefined ? fallback : Number(raw)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${variableName} must be an integer port from 1 to 65535.`)
  }
  return port
}

export function standaloneE2ELifecycle(application: E2EApplication, port: number) {
  validatedE2EPort(undefined, port, 'E2E port')
  if (!['store', 'console'].includes(application)) throw new Error('Invalid E2E application.')
  return {
    globalSetup: application === 'store' ? './scripts/e2e-owned-setup.mjs' : '../../scripts/e2e-owned-setup.mjs',
    metadata: { zentraOwnedE2E: { application, port } },
  }
}

export function e2eArtifactsDirectory(base: string | undefined, application: E2EApplication, fallback: string): string {
  if (base === undefined) return fallback
  if (!isAbsolute(base)) throw new Error('ZENTRA_E2E_ARTIFACTS_BASE must be an absolute directory.')
  return join(base, application)
}
