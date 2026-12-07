import {
  isSolanaError,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SLOT_SKIPPED,
  SOLANA_ERROR__MALFORMED_JSON_RPC_ERROR,
} from '@solana/kit';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {
  Connection,
  PublicKey,
  SendTransactionError,
  SolanaJSONRPCError,
  SolanaJSONRPCErrorCode,
  SystemProgram,
  Transaction,
  VersionedMessage,
  VersionedTransaction,
} from '../src';
import type {ConnectionConfig} from '../src/connection';
import invariant from '../src/utils/assert';

const ENDPOINT = 'http://127.0.0.1:1';
const SKIPPED_SLOT_MESSAGE =
  'Slot 5 was skipped, or missing due to ledger jump to recent snapshot';

type Fetch = NonNullable<ConnectionConfig['fetch']>;

function respondWithBody(body: string): Fetch {
  return () =>
    Promise.resolve(
      new Response(body, {
        headers: {'content-type': 'application/json'},
        status: 200,
      }),
    );
}

function respondWithError(error: unknown): Fetch {
  return respondWithBody(JSON.stringify({error, id: '1', jsonrpc: '2.0'}));
}

function respondToLatestBlockhashThen(otherwise: Fetch): Fetch {
  return (url, options) => {
    const request = JSON.parse(String(options?.body ?? '{}'));
    if (request.method !== 'getLatestBlockhash') {
      return otherwise(url, options);
    }
    return respondWithBody(
      JSON.stringify({
        id: request.id,
        jsonrpc: '2.0',
        result: {
          context: {slot: 1},
          value: {
            blockhash: new PublicKey(2).toBase58(),
            lastValidBlockHeight: 99,
          },
        },
      }),
    )(url, options);
  };
}

function createLegacyTransaction(): Transaction {
  const payer = new PublicKey(1);
  const transaction = new Transaction().add(
    SystemProgram.transfer({fromPubkey: payer, lamports: 1, toPubkey: payer}),
  );
  transaction.feePayer = payer;
  return transaction;
}

async function getRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the promise to reject');
}

function createVersionedTransaction(): VersionedTransaction {
  const message = VersionedMessage.deserialize(
    new Uint8Array([
      1,
      0,
      0,
      1,
      ...new Uint8Array(32).fill(1),
      ...new Uint8Array(32),
      0,
    ]),
  );
  return new VersionedTransaction(message);
}

describe('SolanaJSONRPCError', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prefixes the custom message and keeps the code and data', () => {
    const error = new SolanaJSONRPCError(
      {code: -32005, data: {numSlotsBehind: 42}, message: 'Node is behind'},
      'failed to get health',
    );

    expect(error).to.be.instanceOf(Error);
    expect(error.name).to.eq('SolanaJSONRPCError');
    expect(error.message).to.eq('failed to get health: Node is behind');
    expect(error.code).to.eq(
      SolanaJSONRPCErrorCode.JSON_RPC_SERVER_ERROR_NODE_UNHEALTHY,
    );
    expect(error.data).to.deep.equal({numSlotsBehind: 42});
  });

  it('uses the server message when no custom message is given', () => {
    const error = new SolanaJSONRPCError({code: -32601, message: 'Not found'});

    expect(error.message).to.eq('Not found');
  });

  describe('thrown by Connection', () => {
    it('getBalance rejects with the server code, message and data', async () => {
      const publicKey = new PublicKey(1);
      const connection = new Connection(ENDPOINT, {
        fetch: respondWithError({
          code: -32005,
          data: {numSlotsBehind: 42},
          message: 'Node is behind by 42 slots',
        }),
      });

      const error = await getRejection(connection.getBalance(publicKey));

      invariant(error instanceof SolanaJSONRPCError);
      expect(error.code).to.eq(
        SolanaJSONRPCErrorCode.JSON_RPC_SERVER_ERROR_NODE_UNHEALTHY,
      );
      expect(error.data).to.deep.equal({numSlotsBehind: 42});
      expect(() => JSON.stringify(error)).not.to.throw();
      expect(error.message).to.eq(
        `failed to get balance for ${publicKey.toBase58()}: Node is behind by 42 slots`,
      );
    });

    it('getSlot rejects with a SolanaJSONRPCError', async () => {
      const connection = new Connection(ENDPOINT, {
        fetch: respondWithError({code: -32603, message: 'Internal error'}),
      });

      const error = await getRejection(connection.getSlot());

      invariant(error instanceof SolanaJSONRPCError);
      expect(error.code).to.eq(-32603);
      expect(error.message).to.eq('failed to get slot: Internal error');
    });

    it('getBlock reports a skipped slot with code -32007', async () => {
      const connection = new Connection(ENDPOINT, {
        fetch: respondWithError({code: -32007, message: SKIPPED_SLOT_MESSAGE}),
      });

      const error = await getRejection(connection.getBlock(5));

      invariant(error instanceof SolanaJSONRPCError);
      expect(error.code).to.eq(
        SolanaJSONRPCErrorCode.JSON_RPC_SERVER_ERROR_SLOT_SKIPPED,
      );
      expect(error.message).to.eq(
        `failed to get confirmed block: ${SKIPPED_SLOT_MESSAGE}`,
      );
    });

    it('getParsedBlock reports a skipped slot with code -32007', async () => {
      const connection = new Connection(ENDPOINT, {
        fetch: respondWithError({code: -32007, message: SKIPPED_SLOT_MESSAGE}),
      });

      const error = await getRejection(connection.getParsedBlock(5));

      invariant(error instanceof SolanaJSONRPCError);
      expect(error.code).to.eq(
        SolanaJSONRPCErrorCode.JSON_RPC_SERVER_ERROR_SLOT_SKIPPED,
      );
      expect(error.message).to.eq(
        `failed to get confirmed block: ${SKIPPED_SLOT_MESSAGE}`,
      );
    });

    it('simulateTransaction rejects with a SolanaJSONRPCError for a versioned transaction', async () => {
      const connection = new Connection(ENDPOINT, {
        fetch: respondWithError({code: -32602, message: 'invalid transaction'}),
      });

      const error = await getRejection(
        connection.simulateTransaction(createVersionedTransaction()),
      );

      invariant(error instanceof SolanaJSONRPCError);
      expect(error.code).to.eq(-32602);
      expect(error.message).to.eq(
        'failed to simulate transaction: invalid transaction',
      );
    });

    it('getBalance keeps an undefined code when the error body has none', async () => {
      const publicKey = new PublicKey(1);
      const connection = new Connection(ENDPOINT, {
        fetch: respondWithError({message: 'x'}),
      });

      const error = await getRejection(connection.getBalance(publicKey));

      invariant(error instanceof SolanaJSONRPCError);
      expect(error.code).to.eq(undefined);
      expect(error.message).to.eq(
        `failed to get balance for ${publicKey.toBase58()}: x`,
      );
    });

    it('getBalance keeps a non-numeric code from the error body', async () => {
      const publicKey = new PublicKey(1);
      const connection = new Connection(ENDPOINT, {
        fetch: respondWithError({code: 'abc', message: 'x'}),
      });

      const error = await getRejection(connection.getBalance(publicKey));

      invariant(error instanceof SolanaJSONRPCError);
      expect(error.code).to.eq('abc');
      expect(error.message).to.eq(
        `failed to get balance for ${publicKey.toBase58()}: x`,
      );
    });

    it('converts safe integers in error data to numbers and keeps unsafe ones as bigint', async () => {
      const body =
        '{"jsonrpc":"2.0","id":"1","error":{"code":-32002,"message":"failed",' +
        '"data":{"err":{"InstructionError":[0,{"Custom":1}]},"units":9007199254740993,"list":[1,[2,3]]}}}';
      const connection = new Connection(ENDPOINT, {
        fetch: respondWithBody(body),
      });

      const error = await getRejection(connection.getSlot());

      invariant(error instanceof SolanaJSONRPCError);
      expect(error.code).to.eq(-32002);
      expect(error.data).to.deep.equal({
        err: {InstructionError: [0, {Custom: 1}]},
        list: [1, [2, 3]],
        units: 9007199254740993n,
      });
    });

    it('legacy simulateTransaction logs the server message and rejects with SendTransactionError', async () => {
      const logs = ['Program log: first', 'Program log: boom'];
      const serverMessage = 'Transaction simulation failed: Account not found';
      const consoleErrorStub = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const connection = new Connection(ENDPOINT, {
        fetch: respondToLatestBlockhashThen(
          respondWithError({
            code: -32002,
            data: {err: 'AccountNotFound', logs},
            message: serverMessage,
          }),
        ),
      });

      const error = await getRejection(
        connection.simulateTransaction(createLegacyTransaction()),
      );

      invariant(error instanceof SendTransactionError);
      expect(error.logs).to.deep.equal(logs);
      expect(error.transactionError.message).to.eq(serverMessage);
      expect(consoleErrorStub).toHaveBeenCalledTimes(1);
      const [message, logTrace] = consoleErrorStub.mock.calls[0];
      expect(message).to.eq(serverMessage);
      for (const log of logs) {
        expect(logTrace).to.contain(log);
      }
    });

    it('keeps Kit errors on connection.rpc', async () => {
      const connection = new Connection(ENDPOINT, {
        fetch: respondWithError({code: -32007, message: SKIPPED_SLOT_MESSAGE}),
      });

      const error = await getRejection(connection.rpc.getBlock(5n).send());

      expect(error).not.to.be.instanceOf(SolanaJSONRPCError);
      expect(
        isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SLOT_SKIPPED),
      ).to.eq(true);
    });

    it('leaves an error body without a message to Kit', async () => {
      const connection = new Connection(ENDPOINT, {
        fetch: respondWithError({code: -32000}),
      });

      const error = await getRejection(connection.getBalance(new PublicKey(1)));

      expect(error).not.to.be.instanceOf(SolanaJSONRPCError);
      expect(
        isSolanaError(error, SOLANA_ERROR__MALFORMED_JSON_RPC_ERROR),
      ).to.eq(true);
    });
  });

  describe('errors that are not JSON-RPC responses', () => {
    function createTimingOutConnection(timeoutError: DOMException) {
      return new Connection(ENDPOINT, {
        fetch: () => Promise.reject(timeoutError),
      });
    }

    it('getBlock rethrows a fetch failure unchanged', async () => {
      const timeoutError = new DOMException('timed out', 'TimeoutError');
      const connection = createTimingOutConnection(timeoutError);

      await expect(connection.getBlock(5)).rejects.toBe(timeoutError);
    });

    it('getBalance rethrows a fetch failure unchanged', async () => {
      const timeoutError = new DOMException('timed out', 'TimeoutError');
      const connection = createTimingOutConnection(timeoutError);

      await expect(connection.getBalance(new PublicKey(1))).rejects.toBe(
        timeoutError,
      );
    });

    it('sendRawTransaction does not relabel a fetch failure as SendTransactionError', async () => {
      const timeoutError = new DOMException('timed out', 'TimeoutError');
      const connection = createTimingOutConnection(timeoutError);

      const error = await getRejection(
        connection.sendRawTransaction(createVersionedTransaction().serialize()),
      );

      expect(error).not.to.be.instanceOf(SendTransactionError);
      invariant(error instanceof DOMException);
      expect(error.name).to.eq('TimeoutError');
    });

    it('simulateTransaction rethrows a fetch failure unchanged', async () => {
      const timeoutError = new DOMException('timed out', 'TimeoutError');
      const connection = createTimingOutConnection(timeoutError);

      await expect(
        connection.simulateTransaction(createVersionedTransaction()),
      ).rejects.toBe(timeoutError);
    });

    it('simulateTransaction rethrows a fetch failure unchanged for a legacy transaction', async () => {
      const timeoutError = new DOMException('timed out', 'TimeoutError');
      const connection = new Connection(ENDPOINT, {
        fetch: respondToLatestBlockhashThen(() => Promise.reject(timeoutError)),
      });

      await expect(
        connection.simulateTransaction(createLegacyTransaction()),
      ).rejects.toBe(timeoutError);
    });
  });

  describe('send paths', () => {
    it('sendRawTransaction turns a preflight failure into SendTransactionError', async () => {
      const logs = ['Program log: boom'];
      const connection = new Connection(ENDPOINT, {
        fetch: respondWithError({
          code: -32002,
          data: {err: 'AccountNotFound', logs},
          message: 'Transaction simulation failed: Account not found',
        }),
      });

      const error = await getRejection(
        connection.sendRawTransaction(createVersionedTransaction().serialize()),
      );

      invariant(error instanceof SendTransactionError);
      expect(error.logs).to.deep.equal(logs);
      expect(error.transactionError.message).to.eq(
        'Transaction simulation failed: Account not found',
      );
    });

    it('sendRawTransaction turns a non-preflight JSON-RPC error into SendTransactionError', async () => {
      const connection = new Connection(ENDPOINT, {
        fetch: respondWithError({code: -32005, message: 'Node is behind'}),
      });

      const error = await getRejection(
        connection.sendRawTransaction(createVersionedTransaction().serialize()),
      );

      invariant(error instanceof SendTransactionError);
      expect(error.transactionError.message).to.eq('Node is behind');
    });
  });
});
