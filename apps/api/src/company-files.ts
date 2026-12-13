import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { companyId, ZENTRA_COMPANY_ID } from './company-boundary.js';
const types: Record<string, string> = { png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp', avif:'image/avif', gif:'image/gif' };
export class CompanyFileUnavailable extends Error { constructor() { super('COMPANY_FILE_UNAVAILABLE'); } }
export function imageRoot(id: string, filesRoot: string | undefined, legacyNhImages: string): string {
  id = companyId(id);
  if (filesRoot) return resolve(filesRoot, id, 'images');
  if (id === ZENTRA_COMPANY_ID) return resolve(legacyNhImages);
  throw new CompanyFileUnavailable();
}
export async function readCompanyImage(root: string, filename: string): Promise<{ bytes: Buffer; type: string }> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(filename) || filename.includes('..')) throw new CompanyFileUnavailable();
  const type = types[filename.split('.').at(-1)!.toLowerCase()];
  if (typeof type!=='string') throw new CompanyFileUnavailable();
  let file;
  try {
    if (!(await lstat(root)).isDirectory() || await realpath(root) !== resolve(root)) throw new CompanyFileUnavailable();
    file = await open(resolve(root, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    const current=await lstat(resolve(root,filename));
    if (!current.isFile() || current.dev!==stat.dev || current.ino!==stat.ino || await realpath(root)!==resolve(root)) throw new CompanyFileUnavailable();
    if (!stat.isFile() || stat.size > 20 * 1024 * 1024) throw new CompanyFileUnavailable();
    const bytes = Buffer.alloc(stat.size); let offset = 0;
    while (offset < bytes.length) { const read = await file.read(bytes, offset, bytes.length - offset, offset); if (!read.bytesRead) throw new CompanyFileUnavailable(); offset += read.bytesRead; }
    if ((await file.read(Buffer.alloc(1), 0, 1, offset)).bytesRead) throw new CompanyFileUnavailable();
    return { bytes, type };
  } catch { throw new CompanyFileUnavailable(); }
  finally { await file?.close(); }
}
