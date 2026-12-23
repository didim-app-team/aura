import { describe, expect, it } from 'vitest';
import {
  discoverA2aEndpoint,
  jsonRpcUrlFromCard,
  wellKnownCardUrl,
} from './a2a-card';

describe('a2a-card', () => {
  it('builds well-known URL from origin or card path', () => {
    expect(wellKnownCardUrl('https://remote.example.com/a2a')).toBe(
      'https://remote.example.com/.well-known/agent-card.json'
    );
    expect(
      wellKnownCardUrl('https://remote.example.com/.well-known/agent-card.json')
    ).toBe('https://remote.example.com/.well-known/agent-card.json');
  });

  it('picks JSONRPC supportedInterfaces url', () => {
    expect(
      jsonRpcUrlFromCard({
        supportedInterfaces: [
          { url: 'grpc.example:443', protocolBinding: 'GRPC' },
          { url: 'https://remote.example.com/rpc', protocolBinding: 'JSONRPC' },
        ],
      })
    ).toBe('https://remote.example.com/rpc');
  });

  it('returns null when discovery fails so manual endpoint can stay', async () => {
    const got = await discoverA2aEndpoint('https://remote.example.com', async () => {
      throw new Error('offline');
    });
    expect(got.endpoint).toBeNull();
    expect(got.error).toBeTruthy();
  });
});
