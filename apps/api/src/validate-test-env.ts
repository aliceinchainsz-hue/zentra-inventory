import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { apiRoot } from './config.js';
import { validateTestEnvironment } from './test-environment.js';
const value: unknown = JSON.parse(await readFile(resolve(apiRoot, '../../.local/test-env.json'), 'utf8'));
validateTestEnvironment(value);
if (resolve(value.setupTokenFile) !== resolve(apiRoot, '../../.local/test-setup-token')) throw new Error('İzole test kurulum anahtarı yolu geçersiz.');
console.log('Test hedefi doğrulandı; bağlantı bilgileri gizli tutuldu.');
