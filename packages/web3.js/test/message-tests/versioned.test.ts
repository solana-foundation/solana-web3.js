import {
  blockhash,
  SOLANA_ERROR__CODECS__EXPECTED_DECODER_TO_CONSUME_ENTIRE_BYTE_ARRAY,
  SolanaError,
} from '@solana/kit';
import {describe, expect, it} from 'vitest';

import {MessageV1, VersionedMessage} from '../../src/message';
import {getUniqueAddress} from '../utils/address';

// Base58-encoded SHA-256 digest of "test".
const TEST_RECENT_BLOCKHASH = blockhash(
  'Bjj4AWTNrjQVHqgWbP2XaxXz4DYH1WZMyERHxsad7b2w',
);

describe('VersionedMessage', () => {
  it('deserializeMessageVersion', () => {
    const bufferWithLegacyPrefix = new Uint8Array([1]);
    expect(
      VersionedMessage.deserializeMessageVersion(bufferWithLegacyPrefix),
    ).to.eq('legacy');

    for (const version of [0, 1, 127]) {
      const bufferWithVersionPrefix = new Uint8Array([(1 << 7) + version]);
      expect(
        VersionedMessage.deserializeMessageVersion(bufferWithVersionPrefix),
      ).to.eq(version);
    }
  });

  it('deserialize failure', () => {
    const bufferWithV2Prefix = new Uint8Array([(1 << 7) + 2]);
    expect(() => {
      VersionedMessage.deserialize(bufferWithV2Prefix);
    }).to.throw(
      'Transaction message version 2 deserialization is not supported',
    );
  });

  it('rejects bytes after a version 1 message', () => {
    const serialized = MessageV1.compile({
      instructions: [],
      payerKey: getUniqueAddress(),
      recentBlockhash: TEST_RECENT_BLOCKHASH,
    }).serialize();
    expect(VersionedMessage.deserialize(serialized).version).to.eq(1);

    const withTrailingByte = new Uint8Array(serialized.length + 1);
    withTrailingByte.set(serialized);
    expect(() => {
      VersionedMessage.deserialize(withTrailingByte);
    }).toThrow(
      new SolanaError(
        SOLANA_ERROR__CODECS__EXPECTED_DECODER_TO_CONSUME_ENTIRE_BYTE_ARRAY,
        {expectedLength: serialized.length, numExcessBytes: 1},
      ),
    );
  });
});
