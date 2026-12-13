import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';
test('strict restore table allowlist covers all application migration tables, including durable managed work',async()=>{
 const directory=new URL('../apps/api/migrations/',import.meta.url),names=new Set(['schema_migrations']);
 for(const name of(await fs.readdir(directory)).filter(name=>name.endsWith('.sql'))){const sql=await fs.readFile(new URL(name,directory),'utf8');for(const match of sql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-z_]+)/gi))names.add(match[1]);}
 const script=await fs.readFile(new URL('./local/restore.ps1',import.meta.url),'utf8'),match=script.match(/\$currentTables='([^']+)'/);assert.ok(match);assert.deepEqual(match[1].split(','),[...names].sort());
});
