import JSZip from 'jszip';

export const CONFIG_DEFAULTS_FILENAME = 'config.defaults.json';

/**
 * Read developer Config defaults from an uploaded bundle.
 * Zip root `config.defaults.json` only — single .js/.py has none.
 */
export async function readConfigDefaultsFromBundle(
  file: File
): Promise<Record<string, unknown> | null> {
  const name = (file.name || '').toLowerCase();
  const isZip =
    name.endsWith('.zip') ||
    file.type === 'application/zip' ||
    file.type === 'application/x-zip-compressed';
  if (!isZip) return null;

  const buf = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(buf);
  const entry =
    zip.file(CONFIG_DEFAULTS_FILENAME) ||
    zip.file(`./${CONFIG_DEFAULTS_FILENAME}`);
  if (!entry) {
    // Some zips nest one folder — try first top-level dir.
    const nested = Object.keys(zip.files).find(
      (p) =>
        p.endsWith(`/${CONFIG_DEFAULTS_FILENAME}`) &&
        p.split('/').filter(Boolean).length === 2
    );
    if (!nested) return null;
    const nestedFile = zip.file(nested);
    if (!nestedFile) return null;
    const text = await nestedFile.async('string');
    return parseConfigDefaultsJson(text);
  }
  const text = await entry.async('string');
  return parseConfigDefaultsJson(text);
}

export function parseConfigDefaultsJson(
  text: string
): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if ('runtime' in obj || 'function' in obj) return null;
  return obj;
}
