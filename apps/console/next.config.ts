import type { NextConfig } from 'next';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

// npm workspaces hoist next to the repository root; Turbopack must resolve from there
// (Docker image, fresh clones). A console-local install keeps the old root.
const turbopackRoot = existsSync(join(process.cwd(), 'node_modules', 'next')) ? process.cwd() : resolve(process.cwd(), '..', '..');

const config: NextConfig = {
  distDir: process.env.ZENTRA_SAMPLE_BUILD_ID ? `.next-synthetic/${sampleBuildId()}` : process.env.ZENTRA_ACCEPTANCE_MANAGED === 'true' || process.env.ZENTRA_E2E_BUILD_RUN_ID ? `.next-acceptance/${acceptanceRunId()}` : '.next',
  turbopack: { root: turbopackRoot },
  poweredByHeader: false,
  async headers() {
    return [{ source: '/:path*', headers: [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    ] }];
  },
};
export default config;

function sampleBuildId(){
 const id=process.env.ZENTRA_SAMPLE_BUILD_ID;
 if(!id||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))throw new Error('A unique synthetic build ID is required.');
 return id;
}

function acceptanceRunId(){
 const id=process.env.ZENTRA_E2E_BUILD_RUN_ID||process.env.ZENTRA_ACCEPTANCE_RUN_ID;
 if(!id||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))throw new Error('A unique acceptance run ID is required for the isolated Next build.');
 return id;
}
