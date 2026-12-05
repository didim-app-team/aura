import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import {
  parseConfigDefaultsJson,
  readConfigDefaultsFromBundle,
} from './bundle-config-defaults';

describe('bundle-config-defaults', () => {
  it('parses object JSON and rejects platform keys', () => {
    expect(parseConfigDefaultsJson('{"service":"webkr"}')).toEqual({
      service: 'webkr',
    });
    expect(parseConfigDefaultsJson('{"runtime":"nodejs"}')).toBeNull();
    expect(parseConfigDefaultsJson('[1]')).toBeNull();
    expect(parseConfigDefaultsJson('not-json')).toBeNull();
  });

  it('reads config.defaults.json from zip root', async () => {
    const zip = new JSZip();
    zip.file(
      'config.defaults.json',
      JSON.stringify({ system_prompt: 'hi', tools: [] })
    );
    zip.file('main.js', 'module.exports = {}');
    const blob = await zip.generateAsync({ type: 'blob' });
    const file = new File([blob], 'agent.zip', { type: 'application/zip' });
    await expect(readConfigDefaultsFromBundle(file)).resolves.toEqual({
      system_prompt: 'hi',
      tools: [],
    });
  });

  it('returns null for non-zip files', async () => {
    const file = new File(['x'], 'main.js', { type: 'text/javascript' });
    await expect(readConfigDefaultsFromBundle(file)).resolves.toBeNull();
  });
});
