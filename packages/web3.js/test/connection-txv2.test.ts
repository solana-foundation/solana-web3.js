import {describe, expect, it, vi} from 'vitest';

import {
  Connection,
  type SerializableMessageV2,
  type SerializableTransactionV2,
} from '../src';

function createMockRpcConnection(result: unknown) {
  const requests: Array<{method: string; params: unknown[]}> = [];
  const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(
      typeof init?.body === 'string' ? init.body : '{}',
    ) as {
      id: string;
      method: string;
      params?: unknown[];
    };
    requests.push({method: body.method, params: body.params ?? []});
    return Promise.resolve(
      new Response(
        JSON.stringify({
          id: body.id,
          jsonrpc: '2.0',
          result,
        }),
        {
          headers: {'content-type': 'application/json'},
          status: 200,
        },
      ),
    );
  });

  const connection = new Connection('http://127.0.0.1:8899', {
    fetch: fetchMock,
  });
  return {connection, fetchMock, requests};
}

function decodeBase64(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, 'base64'));
}

describe('Connection TxV2 support', () => {
  const v2MessageBytes = Uint8Array.from([0x82, 0x00, 0x01, 0x02, 0x03]);
  const v2WireBytes = Uint8Array.from([
    0x82, 0x00, 0x01, 0x02, 0x03, 0x00, 0xaa,
  ]);
  const v2UnsignedWireBytes = Uint8Array.from([
    0x82, 0x00, 0x01, 0x02, 0x03, 0x00, 0x00,
  ]);

  const makeMockTxV2 = (): SerializableTransactionV2 => ({
    serialize: vi.fn((config?: {requireAllSignatures?: boolean}) =>
      config?.requireAllSignatures === false
        ? v2UnsignedWireBytes
        : v2WireBytes,
    ),
    serializeMessage: vi.fn(() => v2MessageBytes),
    version: 2,
  });

  it('sendTransaction sends base64-encoded 0x82 wire bytes for a v2 transaction', async () => {
    const hexTxId = 'ab'.repeat(32);
    const {connection, requests} = createMockRpcConnection(hexTxId);
    const txV2 = makeMockTxV2();

    const result = await connection.sendTransaction(txV2, {
      skipPreflight: true,
    });

    expect(result).toBe(hexTxId);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe('sendTransaction');
    const [encodedTx, config] = requests[0]!.params as [
      string,
      Record<string, unknown>,
    ];
    expect(decodeBase64(encodedTx)).toEqual(v2WireBytes);
    expect(decodeBase64(encodedTx)[0]).toBe(0x82);
    expect(config).toMatchObject({encoding: 'base64', skipPreflight: true});
  });

  it('simulateTransaction sends base64-encoded 0x82 wire bytes and allows unsigned v2 when sigVerify is false/omitted', async () => {
    const {connection, requests} = createMockRpcConnection({
      context: {slot: 42},
      value: {err: null, logs: ['Program log: ok'], unitsConsumed: 500},
    });
    const txV2 = makeMockTxV2();

    const response = await connection.simulateTransaction(txV2);

    expect(response.context.slot).toBe(42n);
    expect(response.value.err).toBeNull();
    expect(txV2.serialize).toHaveBeenCalledWith({requireAllSignatures: false});
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe('simulateTransaction');
    const [encodedTx, config] = requests[0]!.params as [
      string,
      Record<string, unknown>,
    ];
    expect(decodeBase64(encodedTx)).toEqual(v2UnsignedWireBytes);
    expect(decodeBase64(encodedTx)[0]).toBe(0x82);
    expect(config).toMatchObject({encoding: 'base64'});
  });

  it('simulateTransaction requires all signatures when sigVerify is true', async () => {
    const {connection, requests} = createMockRpcConnection({
      context: {slot: 43},
      value: {err: null, logs: []},
    });
    const txV2 = makeMockTxV2();

    await connection.simulateTransaction(txV2, {sigVerify: true});

    expect(txV2.serialize).toHaveBeenCalledWith({requireAllSignatures: true});
    const [encodedTx, config] = requests[0]!.params as [
      string,
      Record<string, unknown>,
    ];
    expect(decodeBase64(encodedTx)).toEqual(v2WireBytes);
    expect(config).toMatchObject({encoding: 'base64', sigVerify: true});
  });

  it('getFeeForMessage sends 0x82 v2 message bytes via serializeMessage()', async () => {
    const {connection, requests} = createMockRpcConnection({
      context: {slot: 44},
      value: 5000,
    });
    const msgV2: SerializableMessageV2 = {
      serializeMessage: () => v2MessageBytes,
      version: 2,
    };

    const response = await connection.getFeeForMessage(msgV2, 'confirmed');

    expect(response.value).toBe(5000n);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe('getFeeForMessage');
    const [encodedMessage, config] = requests[0]!.params as [
      string,
      Record<string, unknown>,
    ];
    expect(decodeBase64(encodedMessage)).toEqual(v2MessageBytes);
    expect(decodeBase64(encodedMessage)[0]).toBe(0x82);
    expect(config).toMatchObject({commitment: 'confirmed'});
  });
});
