#!/usr/bin/env node
// Privacy scan: fails when tracked files (content or name) contain developer-machine
// paths, personal contact data or real Trendyol seller identifiers.
// Usage: npm run privacy [-- --json]. Synthetic examples go in scripts/privacy-allowlist.json.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', '.git', '.local', '.next', 'dist', 'coverage']);
const MAX_BYTES = 4 * 1024 * 1024;
// Legacy trace terms are stored encoded so this file never matches itself.
const legacyTerms = ['bmhbIF8tXT9tb2Rh', 'bmhtb2Rh', 'bmhfbW9kYQ==', 'MjUxODU0OA==', 'cnlubWVkaXRlY2g=', 'YWxpY2U=', 'cmF5eWFu', 'emVudHJv'].map(t => Buffer.from(t, 'base64').toString('utf8'));

export const RULES = [
  { id: 'legacy-trace', re: new RegExp(legacyTerms.join('|'), 'gi') },
  { id: 'codex-workspace-path', re: /(?:USERPROFILE|~|%USERPROFILE%|\$env:USERPROFILE)?[\\/]+(?:Documents|Desktop|OneDrive)[\\/]+(?:Codex|zentraweb)\b|[\\/]Codex[\\/]+\d{4}-\d{2}-\d{2}[\\/]/gi },
  { id: 'windows-user-dir', re: /\b[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)([^\\/"'`\s<>*?|:]+)/g, user: 1 },
  { id: 'posix-home-dir', re: /(?:^|[\s"'`=(])\/(?:home|Users)\/([a-z][a-z0-9._-]{1,31})(?=\/)/g, user: 1 },
  { id: 'tr-mobile-phone', re: /(?<![\w.+])(?:\+90|0090|0)[\s.-]?\(?5\d{2}\)?[\s.-]?\d{3}[\s.-]?\d{2}[\s.-]?\d{2}(?!\d)/g },
  { id: 'personal-email', re: /[A-Za-z0-9._%+-]+@(?:gmail|googlemail|hotmail|outlook|live|msn|yahoo|icloud|yandex)\.(?:com(?:\.tr)?|tr)\b/gi },
  { id: 'windows-machine-sid', re: /S-1-5-21-\d{6,}-\d{6,}-\d{6,}-\d+/g },
  // Legacy prefixed identifiers and the bare two-letter token, built from parts so this file never matches itself.
  { id: 'legacy-prefixed-identifier', re: new RegExp('(?:^|[^A-Za-z])(?:' + ['n','h'].join('') + '[A-Z_-]|' + ['N','h'].join('') + '[A-Z]|' + ['N','H'].join('') + '[A-Z_])' + '|[A-Za-z](?:' + ['n','h'].join('') + '|' + ['N','h'].join('') + ')[A-Z]' + '|(?:^|[^A-Za-z0-9_])(?:' + ['n','h'].join('') + '|' + ['N','H'].join('') + '|' + ['N','h'].join('') + '|' + ['n','H'].join('') + ')(?![A-Za-z0-9_])', 'g') },
  { id: 'trendyol-seller-id', re: /(?:supplier|seller|brand|merchant)[_-]?id['"\]]?\s*(?:[:=]|=>|,)\s*['"]?(\d{4,})\b/gi },
];

// Directory names after Users/ or /home/ that are not personal.
const NEUTRAL_USERS = new Set(['<user>', '%USERNAME%', '$env:USERNAME', 'Example', 'Synthetic', 'Synthetic User', 'Public', 'Default', 'runneradmin', 'runner', 'node', 'postgres', 'zentra', 'app', 'user', 'USER', 'username', '${user}', '...', 'me', 'ci']);

function loadAllowlist() {
  const file = join(root, 'scripts', 'privacy-allowlist.json');
  if (!existsSync(file)) return [];
  const entries = JSON.parse(readFileSync(file, 'utf8')).entries;
  if (!Array.isArray(entries)) throw new Error('privacy-allowlist.json: entries[] required');
  for (const e of entries) if (!e.rule || !e.match || !e.reason) throw new Error('privacy-allowlist.json: each entry needs rule, match and reason');
  return entries;
}

function trackedFiles() {
  try {
    return execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean)
      .filter(f => !f.split('/').some(part => SKIP_DIRS.has(part)));
  } catch {
    const out = [];
    const walk = dir => { for (const name of readdirSync(dir)) { if (SKIP_DIRS.has(name)) continue; const p = join(dir, name); const s = statSync(p); if (s.isDirectory()) walk(p); else out.push(relative(root, p).replaceAll('\\', '/')); } };
    walk(root); return out;
  }
}

// Own public repository reference, any owner handle (owner names are never stored in this repository):
// github.com/<owner>/zentra-inventory, with or without .git and sub paths, and <owner>@users.noreply.github.com.
export const OWN_REPOSITORY_REFERENCE = /(?:github\.com[\/:][A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/zentra-inventory(?:\.git)?(?![\w-])|(?:\d+\+)?[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?@users\.noreply\.github\.com(?![\w.-]))/gi;
export function maskOwnRepositoryReferences(line) { return line.replace(OWN_REPOSITORY_REFERENCE, 'repository-reference'); }

// npm integrity values ("integrity": "sha512-<base64>") are random base64 text and can contain any letter pair.
function insideIntegrityHash(line, index, length) {
  for (const m of line.matchAll(/"integrity":\s*"sha(?:1|256|384|512)-[A-Za-z0-9+/=]+"/g)) if (index >= m.index && index + length <= m.index + m[0].length) return true;
  return false;
}

export function scanText(text, file, allowlist = []) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((rawLine, index) => {
    const line = maskOwnRepositoryReferences(rawLine);
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      for (const m of line.matchAll(rule.re)) {
        if (rule.user && NEUTRAL_USERS.has(m[rule.user])) continue;
        const match = m[0].trim();
        if (rule.id === 'legacy-prefixed-identifier' && insideIntegrityHash(rawLine, m.index, m[0].length)) continue;
        if (allowlist.some(a => a.rule === rule.id && match.includes(a.match) && (!a.file || a.file === file))) continue;
        findings.push({ file, line: index + 1, rule: rule.id, match: match.length > 80 ? match.slice(0, 77) + '...' : match });
      }
    }
  });
  return findings;
}

export function runScan() {
  const allowlist = loadAllowlist();
  const findings = [];
  for (const file of trackedFiles()) {
    if (file === 'scripts/privacy-allowlist.json') continue; // the allowlist quotes its own synthetic examples
    findings.push(...scanText(file, file + ' (file name)', allowlist).map(f => ({ ...f, line: 0, file })));
    const abs = join(root, file);
    let buf; try { const s = statSync(abs); if (!s.isFile() || s.size > MAX_BYTES) continue; buf = readFileSync(abs); } catch { continue; }
    if (buf.subarray(0, 8000).includes(0)) continue; // binary
    findings.push(...scanText(buf.toString('utf8'), file, allowlist));
  }
  return findings;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const findings = runScan();
  if (process.argv.includes('--json')) console.log(JSON.stringify({ findings }, null, 2));
  else { for (const f of findings) console.log(f.file + ':' + f.line + '  [' + f.rule + ']  ' + f.match); console.log('privacy scan: ' + findings.length + ' finding(s)'); }
  process.exit(findings.length ? 1 : 0);
}
