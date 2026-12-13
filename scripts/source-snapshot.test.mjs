import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {snapshotSources} from './source-snapshot.mjs';
test('snapshot covers production, tests, migrations, configs, locks and public inputs, while excluding private/generated files',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'zentra-snapshot-'));
 try {
  async function put(name,value='original'){await fs.mkdir(path.dirname(path.join(root,name)),{recursive:true});await fs.writeFile(path.join(root,name),value);}
  const inputs=['src/app.ts','packages/publication-contract/contract.mjs','packages/publication-contract/contract.d.mts','packages/publication-contract/tests/replica.test.mjs','tests/flow.spec.ts','scripts/run.ps1','apps/api/src/orders.ts','apps/api/test/core.test.ts','apps/api/migrations/005.sql','apps/console/lib/api.ts','apps/console/app/page.tsx','apps/console/tests/ui.test.ts','tsconfig.json','apps/console/next.config.ts','package-lock.json','public/photo.jpg'];
  for(const name of inputs)await put(name);
  for(const name of ['apps/api/.env','.local/password','node_modules/package/index.js','evidence/summary.json','.acceptance/build.js','apps/console/.next/routes.json','apps/console/next-env.d.ts'])await put(name,'private-or-generated');
  const before=await snapshotSources(root);assert.deepEqual(Object.keys(before.files).sort(),inputs.sort());
  await put('apps/api/.env','changed-secret');await put('evidence/summary.json','new-result');assert.equal((await snapshotSources(root)).digest,before.digest);
  for(const name of inputs){await put(name,'changed');assert.notEqual((await snapshotSources(root)).digest,before.digest);await put(name);}
  await put('src/new.ts');assert.notEqual((await snapshotSources(root)).digest,before.digest);
  await fs.unlink(path.join(root,'src/new.ts'));await fs.unlink(path.join(root,'public/photo.jpg'));assert.notEqual((await snapshotSources(root)).digest,before.digest);
 }finally{assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('zentra-snapshot-'));await fs.rm(root,{recursive:true});}
});
