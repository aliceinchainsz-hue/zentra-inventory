// Validate without rewriting the user's URL; catalogue images are browser resources.
export function validCatalogImage(value: string): boolean {
  if (value.length > 2048 || value.trim() !== value || [...value].some(character => {
    const code = character.codePointAt(0)!;
    return code <= 31 || code === 127 || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
  })) return false;
  if (/^\/images\/[a-zA-Z0-9._/-]+$/.test(value) && !value.includes('..')) return true;
  if (!/^https:\/\//i.test(value) || value.includes('\\')) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password;
  } catch { return false; }
}
