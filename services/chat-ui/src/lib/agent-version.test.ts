import { describe, expect, it } from 'vitest';
import { activeAgentVersion } from './agent-version';
import type { AgentSource } from './sources';

const a = (name: string, version: string): AgentSource => ({
  id: `${name}@${version}`,
  name,
  version,
  status: 'active',
  kind: 'agent',
});

describe('activeAgentVersion', () => {
  const agents = [a('notion 에이전트', '0.0.1-new'), a('research-agent', '2-nodejs'), a('research-agent', '1-nodejs')];

  it('keeps an active version', () => {
    expect(activeAgentVersion(agents, 'research-agent', '1-nodejs')).toBe('1-nodejs');
  });

  it('moves a retired version to the newest active one with the same name', () => {
    expect(activeAgentVersion(agents, 'notion 에이전트', '0.0.1-old')).toBe('0.0.1-new');
    expect(activeAgentVersion(agents, 'research-agent', '0-gone')).toBe('2-nodejs');
  });

  it('leaves it alone when nothing matches or the list is not loaded', () => {
    expect(activeAgentVersion(agents, 'deleted', '1')).toBe('1');
    expect(activeAgentVersion([], 'notion 에이전트', '0.0.1-old')).toBe('0.0.1-old');
  });
});
