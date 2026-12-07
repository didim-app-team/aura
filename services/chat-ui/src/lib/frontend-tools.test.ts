import { describe, expect, it, beforeEach } from 'vitest';
import {
  clearFrontendTools,
  ensureDefaultFrontendTools,
  listFrontendToolNames,
  registerFrontendTool,
  runFrontendTool,
} from './frontend-tools';

describe('frontend-tools', () => {
  beforeEach(() => {
    clearFrontendTools();
  });

  it('rejects tools outside allowlist', async () => {
    const r = await runFrontendTool('nope', {});
    expect(r.ok).toBe(false);
  });

  it('runs registered tools', async () => {
    registerFrontendTool('echo', (a) => a);
    const r = await runFrontendTool('echo', { x: 1 });
    expect(r).toEqual({ ok: true, result: { x: 1 } });
  });

  it('installs default lab tools', () => {
    ensureDefaultFrontendTools();
    expect(listFrontendToolNames().sort()).toEqual(['echo', 'get_time']);
  });
});
