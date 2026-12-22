import {blake3} from '@noble/hashes/blake3';
import {
  type ClientWithRpc,
  isSolanaError,
  type SimulateTransactionApi,
  SOLANA_ERROR__TRANSACTION__COMPUTE_UNIT_LIMIT_OUT_OF_RANGE,
  SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS,
  SOLANA_ERROR__TRANSACTION__INVALID_HEAP_SIZE,
  type SolanaErrorCode,
} from '@solana/kit';
import {
  type Blockhash,
  Connection,
  Keypair,
  MessageV1,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  type V1TransactionConfig,
  VersionedTransaction,
} from '@solana/web3.js';
import {ML_DSA_44} from '@solana/web3.js-signature-schemes';
import {beforeAll, describe, expect, expectTypeOf, it, vi} from 'vitest';

import {
  DEFAULT_TRANSACTION_V2_SIZE_LIMIT,
  type Ed25519Signer,
  MlDsa44Keypair,
  TRANSACTION_V2_SIZE_LIMITS,
  TransactionV2,
  type TransactionV2Signer,
  type TransactionV2SizeLimit,
} from '../index.js';

const RECENT_BLOCKHASH = new PublicKey(
  Uint8Array.from({length: 32}, (_, index) => index + 1),
).toString() as Blockhash;
const OTHER_BLOCKHASH = new PublicKey(
  new Uint8Array(32).fill(8),
).toString() as Blockhash;
const RECIPIENT = new PublicKey(new Uint8Array(32).fill(9));
const MEMO_PROGRAM_ID = new PublicKey(
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
);
/** Message bytes of the Rust reference v2 message vector, also sRFC 19's v2 test vector */
const REFERENCE_V2_MESSAGE_HEX =
  '82010001040000000404040404040404040404040404040404040404040404040404040404040404010301010101010101010101010101010101010101010101010101010101010101010202020202020202020202020202020202020202020202020202020202020202030303030303030303030303030303030303030303030303030303030303030310270000020203000001010203';
const ED25519_ENTRY_LENGTH = 65;
const ML_DSA_44_ENTRY_LENGTH = 3734;

let ed25519Payer: Keypair;
let ed25519Cosigner: Keypair;
let mlDsaPayer: MlDsa44Keypair;
let mlDsaCosigner: MlDsa44Keypair;

beforeAll(async () => {
  ed25519Payer = await Keypair.fromSeed(new Uint8Array(32).fill(1));
  ed25519Cosigner = await Keypair.fromSeed(new Uint8Array(32).fill(2));
  mlDsaPayer = await MlDsa44Keypair.fromSeed(new Uint8Array(32).fill(3));
  mlDsaCosigner = await MlDsa44Keypair.fromSeed(new Uint8Array(32).fill(4));
});

function transfer(from: PublicKey) {
  return SystemProgram.transfer({
    fromPubkey: from,
    lamports: 1_000,
    toPubkey: RECIPIENT,
  });
}

/** An instruction that needs `signer` to sign without moving its funds. */
function memo(signer: PublicKey, data = new Uint8Array(0)) {
  return new TransactionInstruction({
    data,
    keys: [{isSigner: true, isWritable: false, pubkey: signer}],
    programId: MEMO_PROGRAM_ID,
  });
}

function concat(...parts: Uint8Array[]): Uint8Array {
  return Uint8Array.from(parts.flatMap(part => [...part]));
}

/** The ML-DSA-44 secret key of `keypair`, re-derived from its seed. */
async function mlDsaSecretKey(keypair: MlDsa44Keypair): Promise<Uint8Array> {
  const xi = await crypto.subtle.digest(
    'SHA-256',
    Uint8Array.from([
      ...new TextEncoder().encode('solana-ml-dsa-44-key-derive-v1'),
      ...keypair.seed,
    ]),
  );
  const {secretKey} = await ML_DSA_44.generateKeyPair(new Uint8Array(xi));
  return secretKey;
}

/**
 * The highest bump below `keypair.bump` that derives an off-curve signer
 * address from its ML-DSA-44 public key, with that address.
 */
async function findNonCanonicalSignerAddress(
  keypair: MlDsa44Keypair,
): Promise<[PublicKey, number]> {
  const seeds = [
    new TextEncoder().encode('typed-signer'),
    Uint8Array.of(0x01),
    new Uint8Array(
      await crypto.subtle.digest(
        'SHA-256',
        Uint8Array.from(keypair.mlDsaPublicKey),
      ),
    ),
  ];
  for (let bump = keypair.bump - 1; bump >= 0; bump--) {
    try {
      const address = await PublicKey.createProgramAddress(
        [...seeds, Uint8Array.of(bump)],
        SystemProgram.programId,
      );
      return [address, bump];
    } catch {
      // On-curve addresses are not typed signer addresses.
    }
  }
  throw new Error('No non-canonical bump derives an off-curve address');
}

/** The unsigned transaction whose message is {@link REFERENCE_V2_MESSAGE_HEX}. */
function referenceV2Transaction(): TransactionV2 {
  const address = (byte: number) =>
    new PublicKey(new Uint8Array(32).fill(byte));
  return new TransactionV2({
    feePayer: address(1),
    recentBlockhash: address(4).toString() as Blockhash,
  })
    .add(
      new TransactionInstruction({
        data: Uint8Array.of(1, 2, 3),
        keys: [
          {isSigner: true, isWritable: true, pubkey: address(1)},
          {isSigner: false, isWritable: true, pubkey: address(2)},
        ],
        programId: address(3),
      }),
    )
    .setComputeUnitLimit(10_000);
}

/** An address that no test keypair or program uses. */
function otherAddress(index: number) {
  return new PublicKey(
    Uint8Array.from({length: 32}, (_, byte) => byte + index),
  );
}

/** An instruction that references `count` read-only accounts. */
function readAccounts(count: number, address = otherAddress) {
  return new TransactionInstruction({
    keys: Array.from({length: count}, (_, index) => ({
      isSigner: false,
      isWritable: false,
      pubkey: address(index),
    })),
    programId: MEMO_PROGRAM_ID,
  });
}

/**
 * A v2 wire transaction of `message` that {@link ed25519Payer} signs in every
 * signer slot.
 */
async function signedByPayer(message: MessageV1): Promise<Uint8Array> {
  const messageBytes = message.serialize();
  messageBytes[0] = 0x82;
  const signature = await ed25519Payer.signBytes(messageBytes);
  return concat(
    messageBytes,
    ...Array.from({length: message.header.numRequiredSignatures}, () =>
      concat(Uint8Array.of(0x00), signature),
    ),
  );
}

async function buildSigned(
  feePayer: PublicKey,
  signers: Array<Keypair | MlDsa44Keypair>,
  ...instructions: TransactionInstruction[]
): Promise<TransactionV2> {
  const transaction = new TransactionV2({
    feePayer,
    recentBlockhash: RECENT_BLOCKHASH,
  })
    .add(...instructions)
    .setComputeUnitLimit(300_000);
  await transaction.sign(...signers);
  return transaction;
}

function unsignedTransfer(): TransactionV2 {
  return new TransactionV2({
    feePayer: ed25519Payer.publicKey,
    recentBlockhash: RECENT_BLOCKHASH,
  }).add(transfer(ed25519Payer.publicKey));
}

/** Sets each value of `config` on `transaction` with its setter. */
function configure(
  transaction: TransactionV2,
  config: V1TransactionConfig,
): TransactionV2 {
  return transaction
    .setComputeUnitLimit(config.computeUnitLimit)
    .setLoadedAccountsDataSizeLimit(config.loadedAccountsDataSizeLimit)
    .setPriorityFeeLamports(config.priorityFeeLamports)
    .setHeapSize(config.heapSize);
}

/**
 * An unsigned transfer read with `from` whose message carries
 * `transactionConfig` as written, even values a setter would reject.
 */
async function parsedWithConfig(
  transactionConfig: V1TransactionConfig,
): Promise<TransactionV2> {
  const messageBytes = MessageV1.compile({
    instructions: [transfer(ed25519Payer.publicKey)],
    payerKey: ed25519Payer.publicKey,
    recentBlockhash: RECENT_BLOCKHASH,
    transactionConfig,
  }).serialize();
  messageBytes[0] = 0x82;
  return await TransactionV2.from(
    concat(messageBytes, new Uint8Array(ED25519_ENTRY_LENGTH)),
  );
}

describe('TransactionV2', () => {
  describe('Ed25519 signers', () => {
    it('serializes as the v1 envelope with byte 0x82 and a 0x00 before each signature', async () => {
      const instructions = [
        transfer(ed25519Payer.publicKey),
        memo(ed25519Cosigner.publicKey),
      ];
      const transaction = await buildSigned(
        ed25519Payer.publicKey,
        [ed25519Payer, ed25519Cosigner],
        ...instructions,
      );
      const v1Message = MessageV1.compile({
        instructions,
        payerKey: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
        transactionConfig: {computeUnitLimit: 300_000},
      });
      const signatures = transaction.signatures.map(({signature}) =>
        signature?.scheme === 'ed25519' ? signature.signature : undefined,
      );

      const wire = transaction.serialize();

      const v1Wire = new VersionedTransaction(
        v1Message,
        signatures as Uint8Array[],
      ).serialize();
      const v1MessageLength = v1Message.serialize().length;
      const expected = concat(
        Uint8Array.of(0x82),
        v1Wire.subarray(1, v1MessageLength),
        Uint8Array.of(0x00),
        v1Wire.subarray(v1MessageLength, v1MessageLength + 64),
        Uint8Array.of(0x00),
        v1Wire.subarray(v1MessageLength + 64),
      );
      expect(wire).toEqual(expected);
      expect(transaction.serializeMessage()).toEqual(
        expected.subarray(0, v1MessageLength),
      );
    });

    it('matches the Rust reference v2 message vector', () => {
      const transaction = referenceV2Transaction();

      const message = transaction.serializeMessage();

      expect(Buffer.from(message).toString('hex')).toBe(
        REFERENCE_V2_MESSAGE_HEX,
      );
    });

    it('signs the 0x82 message bytes with each Ed25519 key', async () => {
      const transaction = await buildSigned(
        ed25519Payer.publicKey,
        [ed25519Payer, ed25519Cosigner],
        transfer(ed25519Payer.publicKey),
        memo(ed25519Cosigner.publicKey),
      );
      const message = transaction.serializeMessage();

      const [payer, cosigner] = transaction.signatures;

      expect(message[0]).toBe(0x82);
      expect(payer?.publicKey.equals(ed25519Payer.publicKey)).toBe(true);
      expect(
        await ed25519Payer.verifySignature(
          payer!.signature!.signature,
          message,
        ),
      ).toBe(true);
      expect(
        await ed25519Cosigner.verifySignature(
          cosigner!.signature!.signature,
          message,
        ),
      ).toBe(true);
      expect(await transaction.verifySignatures()).toBe(true);
    });
  });

  describe('ML-DSA-44 signers', () => {
    it('lays out an ML-DSA-44 fee payer entry as scheme, bump, public key and signature', async () => {
      const transaction = await buildSigned(
        mlDsaPayer.signerAddress,
        [mlDsaPayer],
        transfer(mlDsaPayer.signerAddress),
      );
      const message = transaction.serializeMessage();

      const wire = transaction.serialize();

      const entry = wire.subarray(message.length);
      expect(wire.subarray(0, message.length)).toEqual(message);
      expect(entry).toHaveLength(ML_DSA_44_ENTRY_LENGTH);
      expect(entry[0]).toBe(0x01);
      expect(entry[1]).toBe(mlDsaPayer.bump);
      expect(entry.subarray(2, 1314)).toEqual(mlDsaPayer.mlDsaPublicKey);
      expect(
        await ML_DSA_44.verify(
          entry.subarray(1314),
          message,
          mlDsaPayer.mlDsaPublicKey,
          mlDsaPayer.signerAddress.toBytes(),
        ),
      ).toBe(true);
      expect(
        transaction.message.staticAccountKeys[0]?.equals(
          mlDsaPayer.signerAddress,
        ),
      ).toBe(true);
    });

    it('uses the first signer as the fee payer when none is set', async () => {
      const transaction = new TransactionV2({recentBlockhash: RECENT_BLOCKHASH})
        .add(transfer(mlDsaPayer.signerAddress))
        .setComputeUnitLimit(300_000);

      await transaction.sign(mlDsaPayer);

      expect(transaction.feePayer).toBeUndefined();
      expect(
        transaction.message.staticAccountKeys[0]?.equals(
          mlDsaPayer.signerAddress,
        ),
      ).toBe(true);
      expect(await transaction.verifySignatures()).toBe(true);
    });

    it('accepts an externally created ML-DSA-44 signature', async () => {
      const transaction = new TransactionV2({
        feePayer: mlDsaPayer.signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(transfer(mlDsaPayer.signerAddress));

      await transaction.addSignature(mlDsaPayer.signerAddress, {
        bump: mlDsaPayer.bump,
        mlDsaPublicKey: mlDsaPayer.mlDsaPublicKey,
        scheme: 'ml-dsa-44',
        signature: await mlDsaPayer.signBytes(transaction.serializeMessage()),
      });

      expect(await transaction.verifySignatures()).toBe(true);
    });
  });

  describe('mixed signers', () => {
    it.each([
      ['an ML-DSA-44 payer and Ed25519 co-signer', true],
      ['an Ed25519 payer and ML-DSA-44 co-signer', false],
    ])('keeps address order with %s', async (_, mlDsaPays) => {
      const payer = mlDsaPays ? mlDsaPayer : ed25519Payer;
      const cosigner = mlDsaPays ? ed25519Cosigner : mlDsaCosigner;
      const payerAddress = mlDsaPays
        ? mlDsaPayer.signerAddress
        : ed25519Payer.publicKey;
      const cosignerAddress = mlDsaPays
        ? ed25519Cosigner.publicKey
        : mlDsaCosigner.signerAddress;
      const transaction = await buildSigned(
        payerAddress,
        [cosigner, payer],
        transfer(payerAddress),
        memo(cosignerAddress),
      );
      const messageLength = transaction.serializeMessage().length;

      const wire = transaction.serialize();

      const [first, second] = transaction.signatures;
      expect(first?.publicKey.equals(payerAddress)).toBe(true);
      expect(second?.publicKey.equals(cosignerAddress)).toBe(true);
      const firstLength = mlDsaPays
        ? ML_DSA_44_ENTRY_LENGTH
        : ED25519_ENTRY_LENGTH;
      expect(wire[messageLength]).toBe(mlDsaPays ? 0x01 : 0x00);
      expect(wire[messageLength + firstLength]).toBe(mlDsaPays ? 0x00 : 0x01);
      expect(wire).toHaveLength(
        messageLength + ML_DSA_44_ENTRY_LENGTH + ED25519_ENTRY_LENGTH,
      );
      expect(await transaction.verifySignatures()).toBe(true);
    });
  });

  it('has version 2', () => {
    expect(new TransactionV2().version).toBe(2);
  });

  describe('id', () => {
    it('matches the sRFC 19 v2 test vector', () => {
      const transaction = referenceV2Transaction();

      const id = transaction.id;

      expect(Buffer.from(transaction.serializeMessage()).toString('hex')).toBe(
        REFERENCE_V2_MESSAGE_HEX,
      );
      expect(id).toBe(
        'd5fbdabcd1c7d623af43ddc21cf404e3e3ea62459c2520de5448ae318e5dac9f',
      );
    });

    it('is the BLAKE3 hash of the prefix and the message bytes in lowercase hex', async () => {
      const transaction = await buildSigned(
        mlDsaPayer.signerAddress,
        [mlDsaPayer, ed25519Cosigner],
        transfer(mlDsaPayer.signerAddress),
        memo(ed25519Cosigner.publicKey),
      );
      const expected = blake3(
        concat(
          new TextEncoder().encode('solana-tx-message-v1'),
          transaction.serializeMessage(),
        ),
      );

      const id = transaction.id;

      expect(id).toMatch(/^[0-9a-f]{64}$/);
      expect(id).toBe(Buffer.from(expected).toString('hex'));
    });

    it('is the same before and after signing and after parsing', async () => {
      const transaction = new TransactionV2({
        feePayer: mlDsaPayer.signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(transfer(mlDsaPayer.signerAddress));
      const unsigned = transaction.id;

      await transaction.sign(mlDsaPayer);
      const signed = transaction.id;
      await transaction.sign(mlDsaPayer);
      const resigned = transaction.id;
      const parsed = (await TransactionV2.from(transaction.serialize())).id;

      expect(signed).toBe(unsigned);
      expect(resigned).toBe(unsigned);
      expect(parsed).toBe(unsigned);
    });

    it('changes when the message changes', () => {
      const transaction = new TransactionV2({
        feePayer: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(transfer(ed25519Payer.publicKey));
      const before = transaction.id;

      transaction.recentBlockhash = OTHER_BLOCKHASH;

      expect(transaction.id).not.toBe(before);
    });

    it('throws until the fee payer and recent blockhash are set', () => {
      const withoutBlockhash = new TransactionV2({
        feePayer: ed25519Payer.publicKey,
      });
      const withoutFeePayer = new TransactionV2({
        recentBlockhash: RECENT_BLOCKHASH,
      });

      expect(() => withoutBlockhash.id).toThrow(
        'Transaction recentBlockhash required',
      );
      expect(() => withoutFeePayer.id).toThrow(
        'Transaction fee payer required',
      );
    });
  });

  describe('from', () => {
    it('re-serializes a decoded transaction byte for byte', async () => {
      const wire = (
        await buildSigned(
          mlDsaPayer.signerAddress,
          [mlDsaPayer, ed25519Cosigner],
          transfer(mlDsaPayer.signerAddress),
          memo(ed25519Cosigner.publicKey),
        )
      ).serialize();

      const decoded = await TransactionV2.from(wire);

      expect(decoded.serialize()).toEqual(wire);
      expect(decoded.feePayer?.equals(mlDsaPayer.signerAddress)).toBe(true);
      expect(decoded.recentBlockhash).toBe(RECENT_BLOCKHASH);
      expect(await decoded.verifySignatures()).toBe(true);
    });

    it('keeps config values', async () => {
      const transaction = new TransactionV2({
        feePayer: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
      })
        .add(transfer(ed25519Payer.publicKey))
        .setComputeUnitLimit(200_000)
        .setPriorityFeeLamports(5_000n);
      await transaction.sign(ed25519Payer);

      const decoded = await TransactionV2.from(transaction.serialize());

      expect(decoded.message.transactionConfig).toEqual({
        computeUnitLimit: 200_000,
        priorityFeeLamports: 5_000n,
      });
    });

    it('reads a copy of the input that later changes cannot affect', async () => {
      const wire = (
        await buildSigned(
          mlDsaPayer.signerAddress,
          [mlDsaPayer, ed25519Cosigner],
          transfer(mlDsaPayer.signerAddress),
          memo(ed25519Cosigner.publicKey),
        )
      ).serialize();
      const original = Uint8Array.from(wire);

      const pending = TransactionV2.from(wire);
      wire.fill(0);
      const decoded = await pending;

      expect(decoded.serialize()).toEqual(original);
      expect(await decoded.verifySignatures()).toBe(true);
    });

    it('accepts a non-canonical bump that derives an off-curve address', async () => {
      const [signerAddress, bump] =
        await findNonCanonicalSignerAddress(mlDsaPayer);
      const secretKey = await mlDsaSecretKey(mlDsaPayer);
      const transaction = new TransactionV2({
        feePayer: signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(transfer(signerAddress));
      await transaction.addSignature(signerAddress, {
        bump,
        mlDsaPublicKey: mlDsaPayer.mlDsaPublicKey,
        scheme: 'ml-dsa-44',
        signature: await ML_DSA_44.sign(
          transaction.serializeMessage(),
          secretKey,
          signerAddress.toBytes(),
        ),
      });

      const decoded = await TransactionV2.from(transaction.serialize());

      expect(decoded.signatures[0]?.signature).toMatchObject({bump});
      expect(await decoded.verifySignatures()).toBe(true);
    });

    it('does not verify a signature made for the address of another bump', async () => {
      const [signerAddress, bump] =
        await findNonCanonicalSignerAddress(mlDsaPayer);
      const transaction = new TransactionV2({
        feePayer: signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(transfer(signerAddress));
      await transaction.addSignature(signerAddress, {
        bump,
        mlDsaPublicKey: mlDsaPayer.mlDsaPublicKey,
        scheme: 'ml-dsa-44',
        signature: await mlDsaPayer.signBytes(transaction.serializeMessage()),
      });

      const valid = await transaction.verifySignatures();

      expect(valid).toBe(false);
    });

    describe('with writable accounts in an order compilation would change', () => {
      const first = new PublicKey(new Uint8Array(32).fill(21));
      const second = new PublicKey(new Uint8Array(32).fill(22));
      let messageBytes: Uint8Array;
      let wire: Uint8Array;

      beforeAll(async () => {
        const writable = (pubkey: PublicKey) => ({
          isSigner: false,
          isWritable: true,
          pubkey,
        });
        const compiled = MessageV1.compile({
          instructions: [
            new TransactionInstruction({
              keys: [writable(first), writable(second)],
              programId: MEMO_PROGRAM_ID,
            }),
            new TransactionInstruction({
              keys: [writable(second), writable(first)],
              programId: MEMO_PROGRAM_ID,
            }),
            memo(mlDsaCosigner.signerAddress),
          ],
          payerKey: ed25519Payer.publicKey,
          recentBlockhash: RECENT_BLOCKHASH,
          transactionConfig: {
            computeUnitLimit: 1_400_000,
            loadedAccountsDataSizeLimit: 100_000,
          },
        });
        // Swap the two writable accounts so they appear in the reverse of
        // the order compilation assigns.
        const keys = compiled.staticAccountKeys;
        const firstIndex = keys.findIndex(key => key.equals(first));
        const secondIndex = keys.findIndex(key => key.equals(second));
        const swap = (index: number) =>
          index === firstIndex
            ? secondIndex
            : index === secondIndex
              ? firstIndex
              : index;
        const reordered = new MessageV1({
          compiledInstructions: compiled.compiledInstructions.map(ix => ({
            accountKeyIndexes: ix.accountKeyIndexes.map(swap),
            data: ix.data,
            programIdIndex: swap(ix.programIdIndex),
          })),
          header: compiled.header,
          recentBlockhash: RECENT_BLOCKHASH,
          staticAccountKeys: keys.map((_, index) => keys[swap(index)]!),
          transactionConfig: compiled.transactionConfig,
        });
        messageBytes = reordered.serialize();
        messageBytes[0] = 0x82;
        wire = concat(
          messageBytes,
          Uint8Array.of(0x00),
          await ed25519Payer.signBytes(messageBytes),
          Uint8Array.of(0x01, mlDsaCosigner.bump),
          mlDsaCosigner.mlDsaPublicKey,
          await mlDsaCosigner.signBytes(messageBytes),
        );
      });

      it('is a message that decompiling and recompiling changes', () => {
        const v1Bytes = Uint8Array.from(messageBytes);
        v1Bytes[0] = 0x81;

        const recompiled = TransactionMessage.decompile(
          MessageV1.deserialize(v1Bytes),
        )
          .compileToV1Message()
          .serialize();

        expect(recompiled).not.toEqual(v1Bytes);
      });

      it('re-serializes byte for byte', async () => {
        const decoded = await TransactionV2.from(wire);

        expect(decoded.serializeMessage()).toEqual(messageBytes);
        expect(decoded.serialize()).toEqual(wire);
        expect(await decoded.verifySignatures()).toBe(true);
      });

      it('has the ID of the message bytes it was read with', async () => {
        const decoded = await TransactionV2.from(wire);
        const expected = blake3(
          concat(
            new TextEncoder().encode('solana-tx-message-v1'),
            messageBytes,
          ),
        );

        const id = decoded.id;

        expect(id).toBe(Buffer.from(expected).toString('hex'));
      });

      it('discards signatures when setting a field recompiles different bytes', async () => {
        const decoded = await TransactionV2.from(wire);

        decoded.feePayer = ed25519Payer.publicKey;

        expect(decoded.serializeMessage()).not.toEqual(messageBytes);
        expect(decoded.signatures.map(({signature}) => signature)).toEqual([
          null,
          null,
        ]);
      });

      it('keeps its bytes and signatures when the estimate leaves the config unchanged', async () => {
        const decoded = await TransactionV2.from(wire);
        const send = vi.fn(() =>
          Promise.resolve({
            context: {slot: 1n},
            value: {
              accounts: null,
              err: null,
              loadedAccountsDataSize: 5678,
              logs: [],
              returnData: null,
              unitsConsumed: 1_400_000n,
            },
          }),
        );
        const simulateTransaction = vi.fn(() => ({send}));

        await decoded.estimateAndSetResourceLimits({
          rpc: {simulateTransaction},
        } as unknown as ClientWithRpc<SimulateTransactionApi>);

        expect(simulateTransaction).toHaveBeenCalledOnce();
        expect(decoded.serialize()).toEqual(wire);
      });

      it('co-signs the original message bytes', async () => {
        const decoded = await TransactionV2.from(wire);

        await decoded.partialSign(mlDsaCosigner);
        await decoded.partialSign(ed25519Payer);

        const reserialized = decoded.serialize();
        expect(await decoded.verifySignatures()).toBe(true);
        // Ed25519 signing is deterministic; ML-DSA-44 signing is hedged.
        const mlDsaSignatureStart =
          messageBytes.length + ED25519_ENTRY_LENGTH + 2 + 1312;
        expect(reserialized.subarray(0, mlDsaSignatureStart)).toEqual(
          wire.subarray(0, mlDsaSignatureStart),
        );
        expect(
          (await TransactionV2.from(reserialized)).serializeMessage(),
        ).toEqual(messageBytes);
      });
    });
  });

  describe('mutation', () => {
    async function signedTransaction() {
      return await buildSigned(
        mlDsaPayer.signerAddress,
        [mlDsaPayer],
        transfer(mlDsaPayer.signerAddress),
      );
    }

    it.each([
      [
        'adding an instruction',
        (transaction: TransactionV2) => {
          transaction.add(memo(mlDsaPayer.signerAddress));
        },
      ],
      [
        'setting the compute unit limit',
        (transaction: TransactionV2) => {
          transaction.setComputeUnitLimit(1);
        },
      ],
      [
        'unsetting the compute unit limit',
        (transaction: TransactionV2) => {
          transaction.setComputeUnitLimit(undefined);
        },
      ],
      [
        'setting the loaded accounts data size limit',
        (transaction: TransactionV2) => {
          transaction.setLoadedAccountsDataSizeLimit(0);
        },
      ],
      [
        'setting the priority fee',
        (transaction: TransactionV2) => {
          transaction.setPriorityFeeLamports(0n);
        },
      ],
      [
        'setting the heap size',
        (transaction: TransactionV2) => {
          transaction.setHeapSize(32 * 1024);
        },
      ],
      [
        'setting another fee payer',
        (transaction: TransactionV2) => {
          transaction.feePayer = ed25519Payer.publicKey;
        },
      ],
      [
        'setting another recent blockhash',
        (transaction: TransactionV2) => {
          transaction.recentBlockhash = OTHER_BLOCKHASH;
        },
      ],
    ])('discards signatures after %s', async (_, mutate) => {
      const transaction = await signedTransaction();

      mutate(transaction);

      expect(
        transaction.signatures.every(({signature}) => signature === null),
      ).toBe(true);
      expect(() => transaction.serialize()).toThrow('Missing signature');
    });

    it('keeps signatures when setting fields leaves the message bytes unchanged', async () => {
      const transaction = new TransactionV2({
        feePayer: mlDsaPayer.signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(transfer(mlDsaPayer.signerAddress));
      await transaction.sign(mlDsaPayer);
      const wire = transaction.serialize();

      transaction.feePayer = mlDsaPayer.signerAddress;
      transaction.recentBlockhash = RECENT_BLOCKHASH;
      transaction
        .setComputeUnitLimit(undefined)
        .setLoadedAccountsDataSizeLimit(undefined)
        .setPriorityFeeLamports(undefined)
        .setHeapSize(undefined);

      expect(transaction.serialize()).toEqual(wire);
    });

    it('keeps the signatures of a decoded transaction whose recompiled bytes are identical', async () => {
      const wire = (await signedTransaction()).serialize();
      const decoded = await TransactionV2.from(wire);

      decoded.feePayer = mlDsaPayer.signerAddress;

      expect(decoded.serialize()).toEqual(wire);
    });

    it('discards signatures after a held instruction object changes', async () => {
      const instruction = memo(mlDsaPayer.signerAddress);
      const transaction = await buildSigned(
        mlDsaPayer.signerAddress,
        [mlDsaPayer],
        instruction,
      );

      instruction.data = Uint8Array.of(1);

      expect(transaction.signatures[0]?.signature).toBeNull();
    });

    it('recompiles a decoded transaction once it changes', async () => {
      const wire = (await signedTransaction()).serialize();
      const decoded = await TransactionV2.from(wire);
      const before = decoded.serializeMessage();

      decoded.setComputeUnitLimit(1);

      expect(decoded.serializeMessage()).not.toEqual(before);
      expect(decoded.message.transactionConfig).toEqual({
        computeUnitLimit: 1,
      });
      expect(decoded.signatures[0]?.signature).toBeNull();
    });
  });

  describe('rejects', () => {
    let mlDsaWire: Uint8Array;
    let messageLength: number;

    beforeAll(async () => {
      const transaction = await buildSigned(
        mlDsaPayer.signerAddress,
        [mlDsaPayer],
        transfer(mlDsaPayer.signerAddress),
      );
      mlDsaWire = transaction.serialize();
      messageLength = transaction.serializeMessage().length;
    });

    it('an unknown signature scheme', async () => {
      const wire = Uint8Array.from(mlDsaWire);
      wire[messageLength] = 0x02;

      await expect(TransactionV2.from(wire)).rejects.toThrow(
        'Typed signature 0 has unknown signature scheme 0x02',
      );
    });

    it('a truncated typed signature', async () => {
      await expect(
        TransactionV2.from(mlDsaWire.subarray(0, -1)),
      ).rejects.toThrow('Typed signature 0 is truncated');
    });

    it('a missing typed signature', async () => {
      await expect(
        TransactionV2.from(mlDsaWire.subarray(0, messageLength)),
      ).rejects.toThrow('Typed signature 0 is missing');
    });

    it('trailing bytes', async () => {
      await expect(
        TransactionV2.from(concat(mlDsaWire, Uint8Array.of(0))),
      ).rejects.toThrow('Found 1 trailing bytes after the typed signatures');
    });

    it('a v1 transaction', async () => {
      const message = MessageV1.compile({
        instructions: [transfer(ed25519Payer.publicKey)],
        payerKey: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
      });
      const v1 = new VersionedTransaction(message);
      await v1.sign([ed25519Payer]);

      await expect(TransactionV2.from(v1.serialize())).rejects.toThrow(
        'Expected v2 transaction version byte 0x82 but found 0x81',
      );
    });

    it('a bump that does not derive the signer address', async () => {
      const wire = Uint8Array.from(mlDsaWire);
      wire[messageLength + 1] = mlDsaPayer.bump - 1;

      await expect(TransactionV2.from(wire)).rejects.toThrow(
        `ML-DSA-44 public key and bump ${mlDsaPayer.bump - 1} do not derive signer ${mlDsaPayer.signerAddress.toBase58()}`,
      );
    });

    it('a public key that does not derive the signer address', async () => {
      const wire = Uint8Array.from(mlDsaWire);
      wire[messageLength + 2] = wire[messageLength + 2]! ^ 0xff;

      await expect(TransactionV2.from(wire)).rejects.toThrow(
        'do not derive signer',
      );
    });

    it('an added signature from another ML-DSA-44 key', async () => {
      const transaction = new TransactionV2({
        feePayer: mlDsaPayer.signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(transfer(mlDsaPayer.signerAddress));

      await expect(
        transaction.addSignature(mlDsaPayer.signerAddress, {
          bump: mlDsaCosigner.bump,
          mlDsaPublicKey: mlDsaCosigner.mlDsaPublicKey,
          scheme: 'ml-dsa-44',
          signature: await mlDsaCosigner.signBytes(
            transaction.serializeMessage(),
          ),
        }),
      ).rejects.toThrow('do not derive signer');
    });

    it('an added signature for a signer that is not required', async () => {
      const transaction = new TransactionV2({
        feePayer: mlDsaPayer.signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(transfer(mlDsaPayer.signerAddress));

      await expect(
        transaction.addSignature(ed25519Cosigner.publicKey, {
          scheme: 'ed25519',
          signature: new Uint8Array(64),
        }),
      ).rejects.toThrow(
        `unknown signer: ${ed25519Cosigner.publicKey.toBase58()}`,
      );
    });

    it('signing with a key that is not a required signer', async () => {
      const transaction = new TransactionV2({
        feePayer: mlDsaPayer.signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(transfer(mlDsaPayer.signerAddress));

      await expect(transaction.partialSign(mlDsaCosigner)).rejects.toThrow(
        `unknown signer: ${mlDsaCosigner.signerAddress.toBase58()}`,
      );
    });

    it('serializing with a missing signature', async () => {
      const transaction = new TransactionV2({
        feePayer: mlDsaPayer.signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(
        transfer(mlDsaPayer.signerAddress),
        memo(ed25519Cosigner.publicKey),
      );
      await transaction.partialSign(mlDsaPayer);

      expect(() => transaction.serialize()).toThrow(
        `Missing signature for signer(s) [${ed25519Cosigner.publicKey.toBase58()}]`,
      );
    });

    it('more than 12 signers', async () => {
      const cosigners = await Promise.all(
        Array.from({length: 12}, (_, index) =>
          Keypair.fromSeed(new Uint8Array(32).fill(100 + index)),
        ),
      );
      const transaction = new TransactionV2({
        feePayer: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(...cosigners.map(cosigner => memo(cosigner.publicKey)));

      expect(() => transaction.serializeMessage()).toThrow(
        'v2 transactions require 1 to 12 signers but found 13',
      );
    });

    it('building with more than 64 account addresses', () => {
      const transaction = new TransactionV2({
        feePayer: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(readAccounts(63));

      expect(() => transaction.serializeMessage()).toThrow(
        'v2 transactions support at most 64 account addresses but found 65',
      );
    });

    it('building an instruction with more than 255 accounts', () => {
      const transaction = new TransactionV2({
        feePayer: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(readAccounts(256, () => RECIPIENT));

      expect(() => transaction.serializeMessage()).toThrow(
        'v2 transactions support at most 255 accounts per instruction but instruction 0 has 256',
      );
    });

    it('parsing more than 64 account addresses', async () => {
      const staticAccountKeys = [
        ed25519Payer.publicKey,
        ...Array.from({length: 63}, (_, index) => otherAddress(index)),
        MEMO_PROGRAM_ID,
      ];
      const wire = await signedByPayer(
        new MessageV1({
          compiledInstructions: [
            {
              accountKeyIndexes: [],
              data: new Uint8Array(0),
              programIdIndex: 64,
            },
          ],
          header: {
            numReadonlySignedAccounts: 0,
            numReadonlyUnsignedAccounts: 64,
            numRequiredSignatures: 1,
          },
          recentBlockhash: RECENT_BLOCKHASH,
          staticAccountKeys,
        }),
      );

      await expect(TransactionV2.from(wire)).rejects.toThrow(
        'v2 transactions support at most 64 account addresses but found 65',
      );
    });

    it('parsing more than 64 instructions', async () => {
      const wire = await signedByPayer(
        new MessageV1({
          compiledInstructions: Array.from({length: 65}, () => ({
            accountKeyIndexes: [],
            data: new Uint8Array(0),
            programIdIndex: 1,
          })),
          header: {
            numReadonlySignedAccounts: 0,
            numReadonlyUnsignedAccounts: 1,
            numRequiredSignatures: 1,
          },
          recentBlockhash: RECENT_BLOCKHASH,
          staticAccountKeys: [ed25519Payer.publicKey, MEMO_PROGRAM_ID],
        }),
      );

      await expect(TransactionV2.from(wire)).rejects.toThrow(
        'v2 transactions support at most 64 instructions but found 65',
      );
    });

    it('duplicate signer addresses', async () => {
      const wire = await signedByPayer(
        new MessageV1({
          compiledInstructions: [
            {
              accountKeyIndexes: [0, 1],
              data: new Uint8Array(0),
              programIdIndex: 2,
            },
          ],
          header: {
            numReadonlySignedAccounts: 0,
            numReadonlyUnsignedAccounts: 1,
            numRequiredSignatures: 2,
          },
          recentBlockhash: RECENT_BLOCKHASH,
          staticAccountKeys: [
            ed25519Payer.publicKey,
            ed25519Payer.publicKey,
            MEMO_PROGRAM_ID,
          ],
        }),
      );

      await expect(TransactionV2.from(wire)).rejects.toThrow(
        `Duplicate address ${ed25519Payer.publicKey.toBase58()}`,
      );
    });

    it('a signer address repeated among the non-signers', async () => {
      const wire = await signedByPayer(
        new MessageV1({
          compiledInstructions: [
            {
              accountKeyIndexes: [0],
              data: new Uint8Array(0),
              programIdIndex: 1,
            },
          ],
          header: {
            numReadonlySignedAccounts: 0,
            numReadonlyUnsignedAccounts: 2,
            numRequiredSignatures: 1,
          },
          recentBlockhash: RECENT_BLOCKHASH,
          staticAccountKeys: [
            ed25519Payer.publicKey,
            MEMO_PROGRAM_ID,
            ed25519Payer.publicKey,
          ],
        }),
      );

      await expect(TransactionV2.from(wire)).rejects.toThrow(
        `Duplicate address ${ed25519Payer.publicKey.toBase58()}`,
      );
    });

    it('a signer that returns an Ed25519 signature of 64 zero bytes', async () => {
      const transaction = new TransactionV2({
        feePayer: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(transfer(ed25519Payer.publicKey));
      const signer = {
        publicKey: ed25519Payer.publicKey,
        signBytes: () => Promise.resolve(new Uint8Array(64)),
      };

      await expect(transaction.sign(signer)).rejects.toThrow(
        'An Ed25519 signature of 64 zero bytes marks a missing signature',
      );
    });

    it('an added Ed25519 signature of 64 zero bytes', async () => {
      const transaction = new TransactionV2({
        feePayer: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(transfer(ed25519Payer.publicKey));

      await expect(
        transaction.addSignature(ed25519Payer.publicKey, {
          scheme: 'ed25519',
          signature: new Uint8Array(64),
        }),
      ).rejects.toThrow(
        'An Ed25519 signature of 64 zero bytes marks a missing signature',
      );
    });

    it('wire bytes over the size limit', async () => {
      const wire = new Uint8Array(DEFAULT_TRANSACTION_V2_SIZE_LIMIT + 1);
      wire[0] = 0x82;

      await expect(TransactionV2.from(wire)).rejects.toThrow(
        'Transaction too large: 8193 > 8192 bytes',
      );
    });
  });

  describe('signing', () => {
    function unsignedMixed() {
      return new TransactionV2({
        feePayer: mlDsaPayer.signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(
        transfer(mlDsaPayer.signerAddress),
        memo(ed25519Cosigner.publicKey),
      );
    }

    function withoutFeePayer() {
      return new TransactionV2({recentBlockhash: RECENT_BLOCKHASH}).add(
        transfer(mlDsaPayer.signerAddress),
        memo(ed25519Cosigner.publicKey),
      );
    }

    function payerOf(transaction: TransactionV2) {
      return transaction.message.staticAccountKeys[0]?.toBase58();
    }

    it('keeps existing signatures in partialSign', async () => {
      const transaction = unsignedMixed();
      await transaction.partialSign(mlDsaPayer);

      await transaction.partialSign(ed25519Cosigner);

      expect(await transaction.verifySignatures()).toBe(true);
    });

    it('discards existing signatures in sign', async () => {
      const transaction = unsignedMixed();
      await transaction.partialSign(mlDsaPayer, ed25519Cosigner);

      await transaction.sign(ed25519Cosigner);

      const [payer, cosigner] = transaction.signatures;
      expect(payer?.signature).toBeNull();
      expect(cosigner?.signature?.scheme).toBe('ed25519');
    });

    it('signs once for a signer passed twice', async () => {
      const transaction = unsignedMixed();

      await transaction.sign(mlDsaPayer, ed25519Cosigner, mlDsaPayer);

      expect(await transaction.verifySignatures()).toBe(true);
    });

    it('keeps both signatures of overlapping partialSign calls', async () => {
      const transaction = unsignedMixed();

      await Promise.all([
        transaction.partialSign(ed25519Cosigner),
        transaction.partialSign(mlDsaPayer),
      ]);

      expect(await transaction.verifySignatures()).toBe(true);
    });

    it('keeps the message bytes when a signer changes the bytes it is given', async () => {
      const signed = unsignedMixed();
      await signed.sign(mlDsaPayer, ed25519Cosigner);
      const decoded = await TransactionV2.from(signed.serialize());
      const meddlingCosigner: Ed25519Signer = {
        publicKey: ed25519Cosigner.publicKey,
        signBytes: async message => {
          const signature = await ed25519Cosigner.signBytes(message);
          message.fill(0);
          return signature;
        },
      };

      await decoded.partialSign(meddlingCosigner);

      expect(decoded.serializeMessage()).toEqual(signed.serializeMessage());
      expect(await decoded.verifySignatures()).toBe(true);
    });

    it('rejects an Ed25519 signer that returns a signature of the wrong length', async () => {
      const transaction = unsignedMixed();
      const shortCosigner: Ed25519Signer = {
        publicKey: ed25519Cosigner.publicKey,
        signBytes: () => Promise.resolve(new Uint8Array(63)),
      };

      const pending = transaction.partialSign(shortCosigner);

      await expect(pending).rejects.toThrow(
        'Ed25519 signature must be 64 bytes but found 63',
      );
    });

    describe('when signing fails', () => {
      function failingSigner({publicKey}: Keypair): Ed25519Signer {
        return {
          publicKey,
          signBytes: () => Promise.reject(new Error('signer unavailable')),
        };
      }

      it.each<[string, () => Promise<TransactionV2>]>([
        ['built', () => Promise.resolve(unsignedMixed())],
        [
          'parsed',
          () =>
            TransactionV2.from(
              unsignedMixed().serialize({requireAllSignatures: false}),
            ),
        ],
      ])(
        'discards the existing signatures of a %s transaction',
        async (_, create) => {
          const transaction = await create();
          await transaction.partialSign(mlDsaPayer, ed25519Cosigner);

          await expect(
            transaction.sign(mlDsaPayer, failingSigner(ed25519Cosigner)),
          ).rejects.toThrow('signer unavailable');

          expect(
            transaction.signatures.map(({signature}) => signature),
          ).toEqual([null, null]);
          expect(() => transaction.serialize()).toThrow('Missing signature');
          expect(await transaction.verifySignatures(false)).toBe(true);
          expect(await transaction.verifySignatures()).toBe(false);
        },
      );

      it('discards the existing signatures when a signer is not required', async () => {
        const transaction = unsignedMixed();
        await transaction.sign(mlDsaPayer, ed25519Cosigner);

        await expect(
          transaction.sign(mlDsaPayer, mlDsaCosigner),
        ).rejects.toThrow(
          `unknown signer: ${mlDsaCosigner.signerAddress.toBase58()}`,
        );

        expect(transaction.signatures.map(({signature}) => signature)).toEqual([
          null,
          null,
        ]);
      });

      it('discards the existing signatures when the blockhash is missing', async () => {
        const transaction = unsignedMixed();
        await transaction.sign(mlDsaPayer, ed25519Cosigner);
        transaction.recentBlockhash = undefined;

        await expect(
          transaction.sign(mlDsaPayer, ed25519Cosigner),
        ).rejects.toThrow('Transaction recentBlockhash required');
        transaction.recentBlockhash = RECENT_BLOCKHASH;

        expect(transaction.signatures.map(({signature}) => signature)).toEqual([
          null,
          null,
        ]);
      });

      it('keeps the first signer as the payer once a missing blockhash is set', async () => {
        const transaction = new TransactionV2().add(
          transfer(mlDsaPayer.signerAddress),
        );

        await expect(transaction.sign(mlDsaPayer)).rejects.toThrow(
          'Transaction recentBlockhash required',
        );
        transaction.recentBlockhash = RECENT_BLOCKHASH;

        expect(transaction.feePayer).toBeUndefined();
        expect(payerOf(transaction)).toBe(mlDsaPayer.signerAddress.toBase58());
      });

      it.each<[string, () => TransactionV2Signer, () => string]>([
        [
          'is not a required signer',
          () => mlDsaCosigner,
          () => `unknown signer: ${mlDsaCosigner.signerAddress.toBase58()}`,
        ],
        [
          'fails to sign',
          () => failingSigner(ed25519Cosigner),
          () => 'signer unavailable',
        ],
      ])(
        'leaves the fee payer unset when a signer %s',
        async (_, signer, error) => {
          const transaction = withoutFeePayer();

          await expect(transaction.sign(mlDsaPayer, signer())).rejects.toThrow(
            error(),
          );

          expect(transaction.feePayer).toBeUndefined();
        },
      );

      it('uses the first signer of the next sign as the payer', async () => {
        const transaction = withoutFeePayer();
        await expect(
          transaction.sign(mlDsaPayer, failingSigner(ed25519Cosigner)),
        ).rejects.toThrow('signer unavailable');

        await transaction.sign(ed25519Cosigner, mlDsaPayer);

        expect(payerOf(transaction)).toBe(ed25519Cosigner.publicKey.toBase58());
        expect(await transaction.verifySignatures()).toBe(true);
      });
    });

    it('uses the first signer of the latest sign as the payer', async () => {
      const transaction = withoutFeePayer();
      await transaction.sign(mlDsaPayer, ed25519Cosigner);

      await transaction.sign(ed25519Cosigner, mlDsaPayer);

      expect(transaction.feePayer).toBeUndefined();
      expect(payerOf(transaction)).toBe(ed25519Cosigner.publicKey.toBase58());
      expect(await transaction.verifySignatures()).toBe(true);
    });

    it('prefers the fee payer that is set over the first signer', async () => {
      const transaction = unsignedMixed();

      await transaction.sign(ed25519Cosigner, mlDsaPayer);

      expect(transaction.feePayer?.equals(mlDsaPayer.signerAddress)).toBe(true);
      expect(payerOf(transaction)).toBe(mlDsaPayer.signerAddress.toBase58());
      expect(await transaction.verifySignatures()).toBe(true);
    });

    it('falls back to the first signer when the fee payer is unset again', async () => {
      const transaction = withoutFeePayer();
      await transaction.sign(ed25519Cosigner, mlDsaPayer);

      transaction.feePayer = mlDsaPayer.signerAddress;
      expect(payerOf(transaction)).toBe(mlDsaPayer.signerAddress.toBase58());

      transaction.feePayer = undefined;
      expect(payerOf(transaction)).toBe(ed25519Cosigner.publicKey.toBase58());
    });

    it('adds signatures with partialSign when the first signer of sign pays', async () => {
      const transaction = withoutFeePayer();
      await transaction.sign(mlDsaPayer);

      await transaction.partialSign(ed25519Cosigner);

      expect(payerOf(transaction)).toBe(mlDsaPayer.signerAddress.toBase58());
      expect(await transaction.verifySignatures()).toBe(true);
    });
  });

  describe('partially signed', () => {
    function unsignedMixed() {
      return new TransactionV2({
        feePayer: mlDsaPayer.signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(
        transfer(mlDsaPayer.signerAddress),
        memo(ed25519Cosigner.publicKey),
      );
    }

    it('writes each missing signature as 0x00 and 64 zero bytes', () => {
      const transaction = unsignedMixed();
      const message = transaction.serializeMessage();

      const wire = transaction.serialize({requireAllSignatures: false});

      expect(wire).toEqual(
        concat(message, new Uint8Array(ED25519_ENTRY_LENGTH * 2)),
      );
    });

    it('reads 0x00 and 64 zero bytes as a missing signature', async () => {
      const transaction = unsignedMixed();
      await transaction.partialSign(ed25519Cosigner);
      const wire = transaction.serialize({requireAllSignatures: false});

      const decoded = await TransactionV2.from(wire);

      const [payer, cosigner] = decoded.signatures;
      expect(payer?.signature).toBeNull();
      expect(cosigner?.signature?.scheme).toBe('ed25519');
      expect(decoded.serialize({requireAllSignatures: false})).toEqual(wire);
      expect(await decoded.verifySignatures(false)).toBe(true);
      expect(() => decoded.serialize()).toThrow(
        `Missing signature for signer(s) [${mlDsaPayer.signerAddress.toBase58()}]`,
      );
    });

    it('is completed by a co-signer of the parsed transaction', async () => {
      const transaction = unsignedMixed();
      await transaction.partialSign(mlDsaPayer);
      const decoded = await TransactionV2.from(
        transaction.serialize({requireAllSignatures: false}),
      );

      await decoded.partialSign(ed25519Cosigner);

      expect(await decoded.verifySignatures()).toBe(true);
      expect(
        (await TransactionV2.from(decoded.serialize())).serializeMessage(),
      ).toEqual(transaction.serializeMessage());
    });

    it('is completed by an ML-DSA-44 signer of the parsed transaction', async () => {
      const transaction = unsignedMixed();
      await transaction.partialSign(ed25519Cosigner);
      const decoded = await TransactionV2.from(
        transaction.serialize({requireAllSignatures: false}),
      );

      await decoded.partialSign(mlDsaPayer);

      const [payer] = decoded.signatures;
      expect(payer?.signature?.scheme).toBe('ml-dsa-44');
      expect(await decoded.verifySignatures()).toBe(true);
    });

    it('serializes a fully signed transaction identically with either option', async () => {
      const transaction = unsignedMixed();
      await transaction.sign(mlDsaPayer, ed25519Cosigner);

      const partial = transaction.serialize({requireAllSignatures: false});

      expect(partial).toEqual(transaction.serialize());
    });
  });

  describe('verifySignatures', () => {
    it('is false for an Ed25519 signature that does not verify', async () => {
      const transaction = new TransactionV2({
        feePayer: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(transfer(ed25519Payer.publicKey));
      await transaction.addSignature(ed25519Payer.publicKey, {
        scheme: 'ed25519',
        signature: new Uint8Array(64).fill(1),
      });

      const verified = await transaction.verifySignatures();

      expect(verified).toBe(false);
    });

    it('is false for an Ed25519 signature on an ML-DSA-44 signer address', async () => {
      const transaction = new TransactionV2({
        feePayer: mlDsaPayer.signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(transfer(mlDsaPayer.signerAddress));
      await transaction.addSignature(mlDsaPayer.signerAddress, {
        scheme: 'ed25519',
        signature: await ed25519Payer.signBytes(transaction.serializeMessage()),
      });

      const verified = await transaction.verifySignatures();

      expect(verified).toBe(false);
    });

    it('is false for an ML-DSA-44 signature made with an empty context', async () => {
      const secretKey = await mlDsaSecretKey(mlDsaPayer);
      const transaction = new TransactionV2({
        feePayer: mlDsaPayer.signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(transfer(mlDsaPayer.signerAddress));
      await transaction.addSignature(mlDsaPayer.signerAddress, {
        bump: mlDsaPayer.bump,
        mlDsaPublicKey: mlDsaPayer.mlDsaPublicKey,
        scheme: 'ml-dsa-44',
        signature: await ML_DSA_44.sign(
          transaction.serializeMessage(),
          secretKey,
        ),
      });

      expect(await transaction.verifySignatures()).toBe(false);
    });

    it('ignores a missing signature only when not all are required', async () => {
      const transaction = new TransactionV2({
        feePayer: mlDsaPayer.signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(
        transfer(mlDsaPayer.signerAddress),
        memo(ed25519Cosigner.publicKey),
      );
      await transaction.partialSign(mlDsaPayer);

      const partial = await transaction.verifySignatures(false);
      const complete = await transaction.verifySignatures();

      expect(partial).toBe(true);
      expect(complete).toBe(false);
    });
  });

  describe('changes while signing', () => {
    it('rejects a sign whose message changes before it finishes', async () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const slowCosigner: Ed25519Signer = {
        publicKey: ed25519Cosigner.publicKey,
        signBytes: async message => {
          await gate;
          return await ed25519Cosigner.signBytes(message);
        },
      };
      const transaction = new TransactionV2({
        feePayer: mlDsaPayer.signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(
        transfer(mlDsaPayer.signerAddress),
        memo(ed25519Cosigner.publicKey),
      );

      const pending = transaction.sign(mlDsaPayer, slowCosigner);
      transaction.add(memo(mlDsaPayer.signerAddress));
      release();

      await expect(pending).rejects.toThrow(
        'Transaction changed while it was being signed',
      );
      expect(transaction.signatures.map(({signature}) => signature)).toEqual([
        null,
        null,
      ]);
    });

    it('keeps a fee payer that is set before sign finishes', async () => {
      const transaction = new TransactionV2({
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(memo(ed25519Cosigner.publicKey));
      const signer: Ed25519Signer = {
        publicKey: ed25519Cosigner.publicKey,
        signBytes: message => {
          transaction.feePayer = mlDsaPayer.signerAddress;
          return ed25519Cosigner.signBytes(message);
        },
      };

      await expect(transaction.sign(signer)).rejects.toThrow(
        'Transaction changed while it was being signed',
      );

      expect(transaction.feePayer?.equals(mlDsaPayer.signerAddress)).toBe(true);
      expect(transaction.signatures.map(({signature}) => signature)).toEqual([
        null,
        null,
      ]);
    });

    it('leaves the fee payer unset when the blockhash changes before sign finishes', async () => {
      const transaction = new TransactionV2({
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(memo(ed25519Cosigner.publicKey));
      const signer: Ed25519Signer = {
        publicKey: ed25519Cosigner.publicKey,
        signBytes: message => {
          transaction.recentBlockhash = OTHER_BLOCKHASH;
          return ed25519Cosigner.signBytes(message);
        },
      };

      await expect(transaction.sign(signer)).rejects.toThrow(
        'Transaction changed while it was being signed',
      );

      expect(transaction.feePayer).toBeUndefined();
      expect(transaction.signatures[0]?.signature).toBeNull();
    });

    it('rejects an addSignature whose message changes before it finishes', async () => {
      const transaction = new TransactionV2({
        feePayer: mlDsaPayer.signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(memo(ed25519Cosigner.publicKey));
      const signature = await ed25519Cosigner.signBytes(
        transaction.serializeMessage(),
      );

      const rejected = expect(
        transaction.addSignature(ed25519Cosigner.publicKey, {
          scheme: 'ed25519',
          signature,
        }),
      ).rejects.toThrow('Transaction changed while it was being signed');
      transaction.feePayer = ed25519Cosigner.publicKey;
      await transaction.partialSign(ed25519Cosigner);
      await rejected;

      expect(transaction.serialize()).toHaveLength(
        transaction.serializeMessage().length + ED25519_ENTRY_LENGTH,
      );
      expect(await transaction.verifySignatures()).toBe(true);
    });
  });

  describe('size limit', () => {
    let mlDsaThirdSigner: MlDsa44Keypair;

    beforeAll(async () => {
      mlDsaThirdSigner = await MlDsa44Keypair.fromSeed(
        new Uint8Array(32).fill(5),
      );
    });

    /**
     * A transaction that the first of `signerCount` ML-DSA-44 signers pays
     * for, signed by all of them, whose message a memo pads to
     * `messageLength` bytes.
     */
    async function mlDsaSigned(
      signerCount: number,
      messageLength: number,
      sizeLimit?: TransactionV2SizeLimit,
    ) {
      const signers = [mlDsaPayer, mlDsaCosigner, mlDsaThirdSigner].slice(
        0,
        signerCount,
      );
      const build = (memoLength: number) =>
        new TransactionV2({
          feePayer: mlDsaPayer.signerAddress,
          recentBlockhash: RECENT_BLOCKHASH,
          sizeLimit,
        })
          .add(
            transfer(mlDsaPayer.signerAddress),
            ...signers.map((signer, index) =>
              memo(
                signer.signerAddress,
                new Uint8Array(index === 0 ? memoLength : 0),
              ),
            ),
          )
          .setComputeUnitLimit(300_000);
      const unpadded = build(0).serializeMessage().length;
      const transaction = build(messageLength - unpadded);
      await transaction.sign(...signers);
      return transaction;
    }

    it('defaults to 8,192 bytes', () => {
      const transaction = new TransactionV2();

      expect(transaction.sizeLimit).toBe(8192);
      expect(DEFAULT_TRANSACTION_V2_SIZE_LIMIT).toBe(8192);
    });

    it('lists the allowed limits in a frozen array', () => {
      expect(TRANSACTION_V2_SIZE_LIMITS).toEqual([4096, 8192, 12288]);
      expect(Object.isFrozen(TRANSACTION_V2_SIZE_LIMITS)).toBe(true);
    });

    it.each([
      [1, 362, 4096],
      [2, 724, 8192],
      [3, 1086, 12288],
    ] as const)(
      'fits %i ML-DSA-44 signer(s) with a %i-byte message in %i bytes',
      async (signerCount, messageLength, sizeLimit) => {
        const transaction = await mlDsaSigned(
          signerCount,
          messageLength,
          sizeLimit,
        );

        const wire = transaction.serialize();

        expect(transaction.serializeMessage()).toHaveLength(messageLength);
        expect(wire).toHaveLength(sizeLimit);
        expect(
          (await TransactionV2.from(wire, {sizeLimit})).serialize(),
        ).toEqual(wire);
      },
    );

    it.each([
      [1, 363, 4096],
      [2, 725, 8192],
      [3, 1087, 12288],
    ] as const)(
      'rejects %i ML-DSA-44 signer(s) with a %i-byte message in %i bytes',
      async (signerCount, messageLength, sizeLimit) => {
        const transaction = await mlDsaSigned(
          signerCount,
          messageLength,
          sizeLimit,
        );

        expect(() => transaction.serialize()).toThrow(
          `Transaction too large: ${sizeLimit + 1} > ${sizeLimit} bytes`,
        );
      },
    );

    it('applies the default limit when serializing without one', async () => {
      const transaction = await mlDsaSigned(2, 725);

      expect(() => transaction.serialize()).toThrow(
        'Transaction too large: 8193 > 8192 bytes',
      );
    });

    it('parses with the limit it is given and keeps it', async () => {
      const wire = (await mlDsaSigned(2, 725, 12288)).serialize();

      const decoded = await TransactionV2.from(wire, {sizeLimit: 12288});

      expect(decoded.sizeLimit).toBe(12288);
      expect(decoded.serialize()).toEqual(wire);
      await expect(TransactionV2.from(wire)).rejects.toThrow(
        'Transaction too large: 8193 > 8192 bytes',
      );
    });

    it('rejects wire bytes over the limit it parses with', async () => {
      const wire = (await mlDsaSigned(1, 363, 8192)).serialize();

      await expect(TransactionV2.from(wire, {sizeLimit: 4096})).rejects.toThrow(
        'Transaction too large: 4097 > 4096 bytes',
      );
    });

    it.each([1232, 5000, 16384])(
      'rejects a size limit of %i',
      async sizeLimit => {
        const message =
          'Transaction size limit must be one of 4096, 8192, 12288 but found ' +
          sizeLimit;

        expect(
          () =>
            new TransactionV2({
              sizeLimit: sizeLimit as TransactionV2SizeLimit,
            }),
        ).toThrow(message);
        await expect(
          TransactionV2.from(new Uint8Array(0), {
            sizeLimit: sizeLimit as TransactionV2SizeLimit,
          }),
        ).rejects.toThrow(message);
      },
    );
  });

  describe('config setters', () => {
    const FULL_CONFIG = {
      computeUnitLimit: 200_000,
      heapSize: 64 * 1024,
      loadedAccountsDataSizeLimit: 100_000,
      priorityFeeLamports: 5_000n,
    };

    it.each<[string, (transaction: TransactionV2) => unknown, SolanaErrorCode]>(
      [
        [
          'a NaN compute unit limit',
          transaction => transaction.setComputeUnitLimit(NaN),
          SOLANA_ERROR__TRANSACTION__COMPUTE_UNIT_LIMIT_OUT_OF_RANGE,
        ],
        [
          'a fractional compute unit limit',
          transaction => transaction.setComputeUnitLimit(1.5),
          SOLANA_ERROR__TRANSACTION__COMPUTE_UNIT_LIMIT_OUT_OF_RANGE,
        ],
        [
          'a negative compute unit limit',
          transaction => transaction.setComputeUnitLimit(-1),
          SOLANA_ERROR__TRANSACTION__COMPUTE_UNIT_LIMIT_OUT_OF_RANGE,
        ],
        [
          'a compute unit limit over 1,400,000',
          transaction => transaction.setComputeUnitLimit(1_400_001),
          SOLANA_ERROR__TRANSACTION__COMPUTE_UNIT_LIMIT_OUT_OF_RANGE,
        ],
        [
          'a heap size under 32 KiB',
          transaction => transaction.setHeapSize(16 * 1024),
          SOLANA_ERROR__TRANSACTION__INVALID_HEAP_SIZE,
        ],
        [
          'a heap size that is not a whole number of KiB',
          transaction => transaction.setHeapSize(32 * 1024 + 512),
          SOLANA_ERROR__TRANSACTION__INVALID_HEAP_SIZE,
        ],
      ],
    )('rejects %s with Kit’s error', (_, set, code) => {
      const transaction = new TransactionV2();

      expect(() => set(transaction)).toThrow(
        expect.toSatisfy(error => isSolanaError(error, code)),
      );
    });

    it.each([NaN, 1.5, -1, 2 ** 32])(
      'rejects a loaded accounts data size limit of %d',
      loadedAccountsDataSizeLimit => {
        expect(() =>
          new TransactionV2().setLoadedAccountsDataSizeLimit(
            loadedAccountsDataSizeLimit,
          ),
        ).toThrow(
          `loadedAccountsDataSizeLimit must be an integer from 0 to 4294967295 but found ${loadedAccountsDataSizeLimit}`,
        );
      },
    );

    it.each([-1n, 2n ** 64n, 5_000])(
      'rejects a priority fee of %s',
      priorityFeeLamports => {
        expect(() =>
          new TransactionV2().setPriorityFeeLamports(
            priorityFeeLamports as bigint,
          ),
        ).toThrow(
          `priorityFeeLamports must be a bigint from 0 to 18446744073709551615 but found ${priorityFeeLamports}`,
        );
      },
    );

    it.each([
      {computeUnitLimit: 0, loadedAccountsDataSizeLimit: 0},
      {
        computeUnitLimit: 1_400_000,
        heapSize: 256 * 1024,
        loadedAccountsDataSizeLimit: 2 ** 32 - 1,
        priorityFeeLamports: 2n ** 64n - 1n,
      },
    ])('accepts %o', config => {
      const transaction = configure(unsignedTransfer(), config);

      expect(transaction.message.transactionConfig).toEqual(config);
    });

    it.each<
      [
        string,
        (transaction: TransactionV2) => TransactionV2,
        V1TransactionConfig,
      ]
    >([
      [
        'setting the compute unit limit',
        transaction => transaction.setComputeUnitLimit(300_000),
        {computeUnitLimit: 300_000},
      ],
      [
        'unsetting the compute unit limit',
        transaction => transaction.setComputeUnitLimit(undefined),
        {computeUnitLimit: undefined},
      ],
      [
        'setting the loaded accounts data size limit',
        transaction => transaction.setLoadedAccountsDataSizeLimit(0),
        {loadedAccountsDataSizeLimit: 0},
      ],
      [
        'unsetting the loaded accounts data size limit',
        transaction => transaction.setLoadedAccountsDataSizeLimit(undefined),
        {loadedAccountsDataSizeLimit: undefined},
      ],
      [
        'setting the priority fee',
        transaction => transaction.setPriorityFeeLamports(0n),
        {priorityFeeLamports: 0n},
      ],
      [
        'unsetting the priority fee',
        transaction => transaction.setPriorityFeeLamports(undefined),
        {priorityFeeLamports: undefined},
      ],
      [
        'setting the heap size',
        transaction => transaction.setHeapSize(256 * 1024),
        {heapSize: 256 * 1024},
      ],
      [
        'unsetting the heap size',
        transaction => transaction.setHeapSize(undefined),
        {heapSize: undefined},
      ],
    ])('keeps the other values when %s', (_, set, changed) => {
      const transaction = configure(unsignedTransfer(), FULL_CONFIG);

      expect(set(transaction)).toBe(transaction);

      expect(transaction.message.transactionConfig).toEqual({
        ...FULL_CONFIG,
        ...changed,
      });
    });

    it('serializes a value set and then unset as if it was never set', () => {
      const unset = unsignedTransfer()
        .setPriorityFeeLamports(5_000n)
        .setPriorityFeeLamports(undefined);
      const unsetAmongOthers = unsignedTransfer()
        .setComputeUnitLimit(300_000)
        .setHeapSize(64 * 1024)
        .setHeapSize(undefined);

      expect(unset.serializeMessage()).toEqual(
        unsignedTransfer().serializeMessage(),
      );
      expect(unset.message.transactionConfig).toBeUndefined();
      expect(unsetAmongOthers.serializeMessage()).toEqual(
        unsignedTransfer().setComputeUnitLimit(300_000).serializeMessage(),
      );
    });

    it('leaves the transaction unchanged when it throws', async () => {
      const wire = (
        await buildSigned(
          ed25519Payer.publicKey,
          [ed25519Payer],
          transfer(ed25519Payer.publicKey),
        )
      ).serialize();
      const decoded = await TransactionV2.from(wire);

      expect(() => decoded.setComputeUnitLimit(NaN)).toThrow();
      expect(() => decoded.setLoadedAccountsDataSizeLimit(NaN)).toThrow();
      expect(() => decoded.setPriorityFeeLamports(-1n)).toThrow();
      expect(() => decoded.setHeapSize(NaN)).toThrow();

      expect(decoded.message.transactionConfig).toEqual({
        computeUnitLimit: 300_000,
      });
      expect(decoded.serialize()).toEqual(wire);
    });

    it('sets a value beside a parsed config value its setter would reject', async () => {
      const decoded = await parsedWithConfig({heapSize: 1000});

      decoded.setComputeUnitLimit(300_000).setPriorityFeeLamports(5_000n);

      expect(decoded.message.transactionConfig).toEqual({
        computeUnitLimit: 300_000,
        heapSize: 1000,
        priorityFeeLamports: 5_000n,
      });
    });
  });

  describe('estimateAndSetResourceLimits', () => {
    const ESTIMATED = {
      computeUnitLimit: 1534,
      loadedAccountsDataSizeLimit: 5678,
    };

    function fakeClient(
      value: Record<string, unknown> = {},
      gate?: Promise<void>,
    ) {
      const send = vi.fn(async (_: {abortSignal?: AbortSignal}) => {
        await gate;
        return {
          context: {slot: 1n},
          value: {
            accounts: null,
            err: null,
            loadedAccountsDataSize: 5678,
            logs: [],
            returnData: null,
            unitsConsumed: 1234n,
            ...value,
          },
        };
      });
      const simulateTransaction = vi.fn(
        (_wire: string, _config: Record<string, unknown>) => ({send}),
      );
      const client = {
        rpc: {simulateTransaction},
      } as unknown as ClientWithRpc<SimulateTransactionApi>;
      return {client, send, simulateTransaction};
    }

    it('accepts a Connection', () => {
      expectTypeOf<Connection>().toExtend<
        Parameters<TransactionV2['estimateAndSetResourceLimits']>[0]
      >();
    });

    it('sets both limits from a simulation of the v2 transaction', async () => {
      const {client, simulateTransaction} = fakeClient();
      const transaction = unsignedTransfer()
        .setHeapSize(64 * 1024)
        .setPriorityFeeLamports(5_000n);

      expect(await transaction.estimateAndSetResourceLimits(client)).toBe(
        transaction,
      );

      expect(transaction.message.transactionConfig).toEqual({
        ...ESTIMATED,
        heapSize: 64 * 1024,
        priorityFeeLamports: 5_000n,
      });
      expect(simulateTransaction).toHaveBeenCalledOnce();
      const [wire, options] = simulateTransaction.mock.calls[0]!;
      expect(options).toEqual({
        encoding: 'base64',
        replaceRecentBlockhash: true,
        sigVerify: false,
      });
      const bytes = Buffer.from(wire, 'base64');
      expect(bytes[0]).toBe(0x82);
      const simulated = await TransactionV2.from(bytes);
      expect(simulated.message.transactionConfig).toEqual({
        computeUnitLimit: 1_400_000,
        heapSize: 64 * 1024,
        loadedAccountsDataSizeLimit: 64 * 1024 * 1024,
        priorityFeeLamports: 5_000n,
      });
    });

    it.each([
      [
        {computeUnitLimit: 300_000},
        {computeUnitLimit: 300_000, loadedAccountsDataSizeLimit: 5678},
      ],
      [
        {loadedAccountsDataSizeLimit: 100_000},
        {computeUnitLimit: 1534, loadedAccountsDataSizeLimit: 100_000},
      ],
      [{computeUnitLimit: 0, loadedAccountsDataSizeLimit: 0}, ESTIMATED],
      [
        {computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 0},
        ESTIMATED,
      ],
    ])('turns a config of %o into %o', async (config, expected) => {
      const {client} = fakeClient();
      const transaction = configure(unsignedTransfer(), config);

      await transaction.estimateAndSetResourceLimits(client);

      expect(transaction.message.transactionConfig).toEqual(expected);
    });

    it('does not simulate when both limits are explicit', async () => {
      const {client, simulateTransaction} = fakeClient();
      const config = {
        computeUnitLimit: 300_000,
        loadedAccountsDataSizeLimit: 100_000,
      };
      const transaction = configure(unsignedTransfer(), config);

      await transaction.estimateAndSetResourceLimits(client);

      expect(simulateTransaction).not.toHaveBeenCalled();
      expect(transaction.message.transactionConfig).toEqual(config);
    });

    it.each([
      [0, 300],
      [1234, 1534],
      [3000, 3300],
      [100_000, 108_400],
      [1_000_000, 1_020_001],
      [1_390_000, 1_400_000],
    ])(
      'turns %d consumed compute units into a compute unit limit of %d',
      async (unitsConsumed, computeUnitLimit) => {
        const {client} = fakeClient({unitsConsumed: BigInt(unitsConsumed)});
        const transaction = unsignedTransfer();

        await transaction.estimateAndSetResourceLimits(client);

        expect(transaction.message.transactionConfig).toEqual({
          computeUnitLimit,
          loadedAccountsDataSizeLimit: 5678,
        });
      },
    );

    it.each<[string, (estimatedComputeUnits: number) => number, number]>([
      ['the estimate', units => units, 1234],
      ['a fraction, rounded up', units => units * 1.5 + 0.1, 1852],
      ['more than the maximum, capped', () => 2_000_000, 1_400_000],
    ])(
      'sets the compute unit limit getComputeUnitLimitFromEstimate returns: %s',
      async (_, getComputeUnitLimitFromEstimate, computeUnitLimit) => {
        const {client} = fakeClient();
        const transaction = unsignedTransfer();

        await transaction.estimateAndSetResourceLimits(client, {
          getComputeUnitLimitFromEstimate,
        });

        expect(transaction.message.transactionConfig).toEqual({
          computeUnitLimit,
          loadedAccountsDataSizeLimit: 5678,
        });
      },
    );

    it('passes the consumed compute units to getComputeUnitLimitFromEstimate', async () => {
      const {client} = fakeClient();
      const getComputeUnitLimitFromEstimate = vi.fn(() => 2000);

      await unsignedTransfer().estimateAndSetResourceLimits(client, {
        getComputeUnitLimitFromEstimate,
      });

      expect(getComputeUnitLimitFromEstimate).toHaveBeenCalledExactlyOnceWith(
        1234,
      );
    });

    it('keeps an explicit compute unit limit whatever getComputeUnitLimitFromEstimate returns', async () => {
      const {client} = fakeClient();
      const transaction = unsignedTransfer().setComputeUnitLimit(300_000);

      await transaction.estimateAndSetResourceLimits(client, {
        getComputeUnitLimitFromEstimate: () => 2000,
      });

      expect(transaction.message.transactionConfig).toEqual({
        computeUnitLimit: 300_000,
        loadedAccountsDataSizeLimit: 5678,
      });
    });

    it('rejects an invalid compute unit limit from getComputeUnitLimitFromEstimate', async () => {
      const {client} = fakeClient();
      const transaction = unsignedTransfer();

      await expect(
        transaction.estimateAndSetResourceLimits(client, {
          getComputeUnitLimitFromEstimate: () => NaN,
        }),
      ).rejects.toSatisfy(error =>
        isSolanaError(
          error,
          SOLANA_ERROR__TRANSACTION__COMPUTE_UNIT_LIMIT_OUT_OF_RANGE,
        ),
      );
      expect(transaction.message.transactionConfig).toBeUndefined();
    });

    it('rejects a parsed config value its setter would reject, without simulating', async () => {
      const {client, simulateTransaction} = fakeClient();
      const decoded = await parsedWithConfig({heapSize: 1000});

      await expect(
        decoded.estimateAndSetResourceLimits(client),
      ).rejects.toSatisfy(error =>
        isSolanaError(error, SOLANA_ERROR__TRANSACTION__INVALID_HEAP_SIZE),
      );
      expect(simulateTransaction).not.toHaveBeenCalled();
    });

    it('keeps the estimated limits when the priority fee is set afterwards', async () => {
      const {client} = fakeClient();
      const transaction = unsignedTransfer();

      await transaction.estimateAndSetResourceLimits(client);
      transaction.setPriorityFeeLamports(5_000n);

      expect(transaction.message.transactionConfig).toEqual({
        ...ESTIMATED,
        priorityFeeLamports: 5_000n,
      });
    });

    it('passes its options to the simulation', async () => {
      const {client, send, simulateTransaction} = fakeClient();
      const abortSignal = new AbortController().signal;

      await unsignedTransfer().estimateAndSetResourceLimits(client, {
        abortSignal,
        commitment: 'processed',
        getComputeUnitLimitFromEstimate: units => units,
        minContextSlot: 42n,
      });

      expect(simulateTransaction.mock.calls[0]![1]).toEqual({
        commitment: 'processed',
        encoding: 'base64',
        minContextSlot: 42n,
        replaceRecentBlockhash: true,
        sigVerify: false,
      });
      expect(send).toHaveBeenCalledWith({abortSignal});
    });

    it('discards signatures when it changes the config', async () => {
      const {client} = fakeClient();
      const transaction = unsignedTransfer();
      await transaction.sign(ed25519Payer);

      await transaction.estimateAndSetResourceLimits(client);

      expect(transaction.signatures[0]?.signature).toBeNull();
    });

    it('throws until the fee payer and recent blockhash are set', async () => {
      const {client, simulateTransaction} = fakeClient();
      const transaction = new TransactionV2().add(
        transfer(ed25519Payer.publicKey),
      );

      await expect(
        transaction.estimateAndSetResourceLimits(client),
      ).rejects.toThrow('Transaction recentBlockhash required');
      transaction.recentBlockhash = RECENT_BLOCKHASH;
      await expect(
        transaction.estimateAndSetResourceLimits(client),
      ).rejects.toThrow('Transaction fee payer required');
      expect(simulateTransaction).not.toHaveBeenCalled();
    });

    it('rejects when the transaction changes during the simulation', async () => {
      let release!: () => void;
      const {client} = fakeClient(
        {},
        new Promise<void>(resolve => {
          release = resolve;
        }),
      );
      const transaction = unsignedTransfer();

      const pending = transaction.estimateAndSetResourceLimits(client);
      transaction.add(memo(ed25519Payer.publicKey));
      release();

      await expect(pending).rejects.toThrow(
        'Transaction changed while its resource limits were being estimated',
      );
      expect(transaction.message.transactionConfig).toBeUndefined();
    });

    it('rejects with Kit’s error when the simulation fails', async () => {
      const {client} = fakeClient({err: 'AccountNotFound'});
      const transaction = unsignedTransfer();

      await expect(
        transaction.estimateAndSetResourceLimits(client),
      ).rejects.toSatisfy(error =>
        isSolanaError(
          error,
          SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS,
        ),
      );
      expect(transaction.message.transactionConfig).toBeUndefined();
    });
  });

  describe('with a Connection', () => {
    /** A `Connection` whose RPC answers every request with `result`. */
    function fakeConnection(result: unknown) {
      const requests: Array<{
        method: string;
        params: [string, Record<string, unknown>?];
      }> = [];
      const connection = new Connection('http://localhost:8899', {
        commitment: 'confirmed',
        fetch: (_input, init) => {
          const {id, method, params} = JSON.parse(init?.body as string);
          requests.push({method, params});
          return Promise.resolve(Response.json({id, jsonrpc: '2.0', result}));
        },
      });
      return {connection, requests};
    }

    it('simulates without signatures', async () => {
      const {connection, requests} = fakeConnection({
        context: {slot: 1},
        value: {accounts: null, err: null, logs: []},
      });
      const transaction = unsignedTransfer();

      const {value} = await connection.simulateTransaction(transaction);

      expect(value.err).toBeNull();
      expect(requests).toHaveLength(1);
      const {method, params} = requests[0]!;
      expect(method).toBe('simulateTransaction');
      expect(Uint8Array.from(Buffer.from(params[0], 'base64'))).toEqual(
        transaction.serialize({requireAllSignatures: false}),
      );
    });

    it('requires every signature to simulate with sigVerify', async () => {
      const {connection, requests} = fakeConnection(null);

      await expect(
        connection.simulateTransaction(unsignedTransfer(), {sigVerify: true}),
      ).rejects.toThrow('Missing signature for signer(s)');

      expect(requests).toHaveLength(0);
    });

    it('gets the fee for the message bytes that signers sign', async () => {
      const {connection, requests} = fakeConnection({
        context: {slot: 1},
        value: 5000,
      });
      const transaction = unsignedTransfer();

      const {value} = await connection.getFeeForMessage(transaction);

      expect(value).toBe(5000n);
      expect(requests).toHaveLength(1);
      const {method, params} = requests[0]!;
      expect(method).toBe('getFeeForMessage');
      const bytes = Uint8Array.from(Buffer.from(params[0], 'base64'));
      expect(bytes[0]).toBe(0x82);
      expect(bytes).toEqual(transaction.serializeMessage());
    });

    it('sends a signed transaction and resolves to its ID', async () => {
      const transaction = unsignedTransfer();
      await transaction.sign(ed25519Payer);
      const {connection, requests} = fakeConnection(transaction.id);

      const transactionId = await connection.sendTransaction(transaction);

      expect(transactionId).toBe(transaction.id);
      expect(requests).toHaveLength(1);
      const {method, params} = requests[0]!;
      expect(method).toBe('sendTransaction');
      expect(Uint8Array.from(Buffer.from(params[0], 'base64'))).toEqual(
        transaction.serialize(),
      );
    });

    it('requires every signature to send', async () => {
      const {connection, requests} = fakeConnection(null);

      await expect(
        connection.sendTransaction(unsignedTransfer()),
      ).rejects.toThrow('Missing signature for signer(s)');

      expect(requests).toHaveLength(0);
    });
  });
});
