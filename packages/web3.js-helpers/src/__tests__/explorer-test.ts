import {describe, expect, it} from 'vitest';

import {getExplorerLink} from '../index.js';

describe('getExplorerLink', () => {
  it('defaults to mainnet with no cluster param', () => {
    expect(getExplorerLink('address', 'abc')).toBe(
      'https://explorer.solana.com/address/abc',
    );
  });

  it.each(['mainnet', 'mainnet-beta'] as const)(
    'omits the cluster param for %s',
    cluster => {
      expect(getExplorerLink('tx', 'sig', cluster)).toBe(
        'https://explorer.solana.com/tx/sig',
      );
    },
  );

  it('maps transaction and tx to the same path', () => {
    expect(getExplorerLink('transaction', 'sig', 'devnet')).toBe(
      getExplorerLink('tx', 'sig', 'devnet'),
    );
  });

  it('adds the cluster param for devnet and testnet', () => {
    expect(getExplorerLink('block', '42', 'devnet')).toBe(
      'https://explorer.solana.com/block/42?cluster=devnet',
    );
    expect(getExplorerLink('address', 'abc', 'testnet')).toBe(
      'https://explorer.solana.com/address/abc?cluster=testnet',
    );
  });

  it('points localnet at a custom localhost URL', () => {
    expect(getExplorerLink('tx', 'sig', 'localnet')).toBe(
      'https://explorer.solana.com/tx/sig?cluster=custom&customUrl=http%3A%2F%2Flocalhost%3A8899',
    );
  });

  it('encodes the id into the path', () => {
    expect(getExplorerLink('address', 'a?b#c', 'devnet')).toBe(
      'https://explorer.solana.com/address/a%3Fb%23c?cluster=devnet',
    );
  });
});
