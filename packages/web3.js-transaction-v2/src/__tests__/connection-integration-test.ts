import {
  type Blockhash,
  Connection,
  PublicKey,
  SystemProgram,
} from '@solana/web3.js';
import {describe, expect, it, vi} from 'vitest';

import {MlDsa44Keypair, TransactionV2} from '../index.js';

const RECENT_BLOCKHASH = new PublicKey(
  Uint8Array.from({length: 32}, (_, index) => index + 1),
).toString() as Blockhash;
const RECIPIENT = new PublicKey(new Uint8Array(32).fill(9));

function createMockConnection(result: unknown) {
  const requests: Array<{method: string; params: unknown[]}> = [];
  const connection = new Connection('http://127.0.0.1:8899', {
    fetch: vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(
        typeof init?.body === 'string' ? init.body : '{}',
      ) as {
        id: string;
        method: string;
        params?: unknown[];
      };
      requests.push({method: body.method, params: body.params ?? []});
      return Promise.resolve(
        new Response(JSON.stringify({id: body.id, jsonrpc: '2.0', result}), {
          headers: {'content-type': 'application/json'},
          status: 200,
        }),
      );
    }),
  });
  return {connection, requests};
}

function decodeBase64(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, 'base64'));
}

describe('TransactionV2 with Connection', () => {
  it('exposes version 2 and works with sendTransaction, simulateTransaction, and getFeeForMessage using 0x82 bytes', async () => {
    const payer = await MlDsa44Keypair.generate();
    const tx = new TransactionV2({
      feePayer: payer.signerAddress,
      recentBlockhash: RECENT_BLOCKHASH,
    }).add(
      SystemProgram.transfer({
        fromPubkey: payer.signerAddress,
        lamports: 1000,
        toPubkey: RECIPIENT,
      }),
    );

    expect(tx.version).toBe(2);
    // Contrast: tx.message.serialize() is 0x81 (V1), whereas tx.serializeMessage() is 0x82 (V2)
    expect(tx.message.serialize()[0]).toBe(0x81);
    expect(tx.serializeMessage()[0]).toBe(0x82);

    // 1. getFeeForMessage on unsigned TransactionV2 sends 0x82 V2 message bytes
    {
      const {connection, requests} = createMockConnection({
        context: {slot: 100},
        value: 5000,
      });
      const fee = await connection.getFeeForMessage(tx, 'confirmed');
      expect(fee.value).toBe(5000n);
      const [encodedMsg] = requests[0]!.params as [string];
      const decoded = decodeBase64(encodedMsg);
      expect(decoded[0]).toBe(0x82);
      expect(decoded).toEqual(tx.serializeMessage());
    }

    // 2. simulateTransaction on unsigned TransactionV2 succeeds when sigVerify is omitted/false
    {
      const {connection, requests} = createMockConnection({
        context: {slot: 101},
        value: {err: null, logs: []},
      });
      const sim = await connection.simulateTransaction(tx);
      expect(sim.value.err).toBeNull();
      const [encodedWire] = requests[0]!.params as [string];
      const decoded = decodeBase64(encodedWire);
      expect(decoded[0]).toBe(0x82);
      expect(decoded).toEqual(tx.serialize({requireAllSignatures: false}));
    }

    // 3. Sign with ML-DSA-44 and sendTransaction
    await tx.sign(payer);
    {
      const {connection, requests} = createMockConnection(tx.id);
      const sig = await connection.sendTransaction(tx, {skipPreflight: true});
      expect(sig).toBe(tx.id);
      const [encodedWire] = requests[0]!.params as [string];
      const decoded = decodeBase64(encodedWire);
      expect(decoded[0]).toBe(0x82);
      expect(decoded).toEqual(tx.serialize());
    }

    // 4. simulateTransaction with sigVerify: true sends signed 0x82 wire bytes
    {
      const {connection, requests} = createMockConnection({
        context: {slot: 102},
        value: {err: null, logs: []},
      });
      await connection.simulateTransaction(tx, {sigVerify: true});
      const [encodedWire] = requests[0]!.params as [string];
      expect(decodeBase64(encodedWire)).toEqual(tx.serialize());
    }
  });
});
