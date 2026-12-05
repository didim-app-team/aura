import { describe, expect, it } from 'vitest';
import {
  configFromEntries,
  entriesFromConfig,
  overlayEntriesFromSourceConfig,
  type ConfigEntry,
} from './config-entries';

describe('config-entries', () => {
  it('round-trips flat string entries', () => {
    const entries: ConfigEntry[] = [
      { key: 'model', value: 'gpt' },
      { key: 'temp', value: '0.2' },
    ];
    expect(configFromEntries(entries)).toEqual({ model: 'gpt', temp: 0.2 });
    expect(entriesFromConfig({ model: 'gpt', temp: 0.2 })).toEqual([
      { key: 'model', value: 'gpt' },
      { key: 'temp', value: '0.2' },
    ]);
  });

  it('skips blank keys and empty trailing rows', () => {
    expect(
      configFromEntries([
        { key: '', value: 'x' },
        { key: 'a', value: '1' },
        { key: '  ', value: 'y' },
      ])
    ).toEqual({ a: 1 });
  });

  it('parses JSON object/array values', () => {
    expect(
      configFromEntries([{ key: 'tools', value: '["a","b"]' }])
    ).toEqual({ tools: ['a', 'b'] });
  });

  it('pretty-prints object/array values for editing', () => {
    const rows = entriesFromConfig({
      tools: [
        { server: 'weather', version: '1', name: 'weather' },
      ],
    });
    expect(rows[0].value).toContain('\n');
    expect(rows[0].value).toContain('"server": "weather"');
    expect(configFromEntries(rows)).toEqual({
      tools: [{ server: 'weather', version: '1', name: 'weather' }],
    });
  });

  it('starts from empty object as one blank row', () => {
    expect(entriesFromConfig({})).toEqual([{ key: '', value: '' }]);
  });

  it('omits blank values when requested (overlay inherit)', () => {
    expect(
      configFromEntries(
        [
          { key: 'service', value: 'news' },
          { key: 'display', value: '  ' },
          { key: 'timezone', value: '' },
        ],
        { omitBlankValues: true }
      )
    ).toEqual({ service: 'news' });
  });

  it('seeds overlay rows as source keys with empty values', () => {
    expect(
      overlayEntriesFromSourceConfig({
        service: 'webkr',
        display: '10',
      })
    ).toEqual([
      { key: 'service', value: '' },
      { key: 'display', value: '' },
    ]);
  });
});
