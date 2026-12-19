import {blake3} from '@noble/hashes/blake3';
import {
  type Blockhash,
  Keypair,
  MessageV1,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import {ML_DSA_44} from '@solana/web3.js-signature-schemes';
import {beforeAll, describe, expect, it} from 'vitest';

import {
  DEFAULT_TRANSACTION_V2_SIZE_LIMIT,
  type Ed25519Signer,
  MlDsa44Keypair,
  TRANSACTION_V2_SIZE_LIMITS,
  TransactionV2,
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
    .setConfig({computeUnitLimit: 10_000});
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
    .setConfig({computeUnitLimit: 300_000});
  await transaction.sign(...signers);
  return transaction;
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
        .setConfig({computeUnitLimit: 300_000});

      await transaction.sign(mlDsaPayer);

      expect(transaction.feePayer?.equals(mlDsaPayer.signerAddress)).toBe(true);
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
        .setConfig({computeUnitLimit: 200_000, priorityFeeLamports: 5_000n});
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
          transactionConfig: {computeUnitLimit: 300_000},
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
        'setting the config',
        (transaction: TransactionV2) => {
          transaction.setConfig({computeUnitLimit: 1});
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
      transaction.setConfig(undefined);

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

      decoded.setConfig({computeUnitLimit: 1});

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
          .setConfig({computeUnitLimit: 300_000});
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

  describe('setConfig validation', () => {
    it('accepts valid runtime boundary values for every config field', async () => {
      const transaction = new TransactionV2({
        feePayer: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
      })
        .add(transfer(ed25519Payer.publicKey))
        .setConfig({
          computeUnitLimit: 0xffff_ffff,
          heapSize: 32 * 1024,
          loadedAccountsDataSizeLimit: 1,
          priorityFeeLamports: 0xffff_ffff_ffff_ffffn,
        });
      await transaction.sign(ed25519Payer);

      const decoded = await TransactionV2.from(transaction.serialize());

      expect(decoded.message.transactionConfig).toEqual({
        computeUnitLimit: 0xffff_ffff,
        heapSize: 32 * 1024,
        loadedAccountsDataSizeLimit: 1,
        priorityFeeLamports: 0xffff_ffff_ffff_ffffn,
      });

      transaction.setConfig({
        computeUnitLimit: 0,
        heapSize: 256 * 1024,
        loadedAccountsDataSizeLimit: 0xffff_ffff,
        priorityFeeLamports: 0n,
      });
      await transaction.sign(ed25519Payer);

      const decodedMax = await TransactionV2.from(transaction.serialize());
      expect(decodedMax.message.transactionConfig).toEqual({
        computeUnitLimit: 0,
        heapSize: 256 * 1024,
        loadedAccountsDataSizeLimit: 0xffff_ffff,
        priorityFeeLamports: 0n,
      });
    });

    it.each([
      0,
      1234,
      32 * 1024 - 1024,
      32 * 1024 + 1,
      65_537,
      256 * 1024 + 1024,
      524_288,
      -1024,
      32_768.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ])('rejects invalid heapSize %s', badHeapSize => {
      const transaction = new TransactionV2({
        feePayer: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
      });

      expect(() => transaction.setConfig({heapSize: badHeapSize})).toThrow(
        `heapSize must be a multiple of 1024 between 32768 and 262144 but found ${String(badHeapSize)}`,
      );
    });

    it.each([
      0,
      -1,
      1.5,
      0x1_0000_0000,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ])('rejects invalid loadedAccountsDataSizeLimit %s', badLimit => {
      const transaction = new TransactionV2({
        feePayer: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
      });

      expect(() =>
        transaction.setConfig({loadedAccountsDataSizeLimit: badLimit}),
      ).toThrow(
        `loadedAccountsDataSizeLimit must be an integer between 1 and 4294967295 but found ${String(badLimit)}`,
      );
    });

    it.each([
      -1,
      1.5,
      0x1_0000_0000,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ])('rejects invalid computeUnitLimit %s', badLimit => {
      const transaction = new TransactionV2({
        feePayer: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
      });

      expect(() => transaction.setConfig({computeUnitLimit: badLimit})).toThrow(
        `computeUnitLimit must be an integer between 0 and 4294967295 but found ${String(badLimit)}`,
      );
    });

    it.each([
      -1n,
      1n << 64n,
      100 as unknown as bigint,
      Number.NaN as unknown as bigint,
    ])('rejects invalid priorityFeeLamports %s', badFee => {
      const transaction = new TransactionV2({
        feePayer: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
      });

      expect(() =>
        transaction.setConfig({priorityFeeLamports: badFee}),
      ).toThrow(
        `priorityFeeLamports must be a bigint between 0 and 18446744073709551615 but found ${String(badFee)}`,
      );
    });

    it('keeps existing config and signatures when validation fails', async () => {
      const transaction = new TransactionV2({
        feePayer: ed25519Payer.publicKey,
        recentBlockhash: RECENT_BLOCKHASH,
      })
        .add(transfer(ed25519Payer.publicKey))
        .setConfig({
          computeUnitLimit: 300_000,
          heapSize: 65_536,
          loadedAccountsDataSizeLimit: 64 * 1024 * 1024,
        });
      await transaction.sign(ed25519Payer);
      const wireBefore = transaction.serialize();

      expect(() => transaction.setConfig({heapSize: 1234})).toThrow(
        'heapSize must be a multiple of 1024 between 32768 and 262144 but found 1234',
      );
      expect(() =>
        transaction.setConfig({loadedAccountsDataSizeLimit: 0}),
      ).toThrow(
        'loadedAccountsDataSizeLimit must be an integer between 1 and 4294967295 but found 0',
      );

      expect(transaction.message.transactionConfig).toEqual({
        computeUnitLimit: 300_000,
        heapSize: 65_536,
        loadedAccountsDataSizeLimit: 64 * 1024 * 1024,
      });
      expect(transaction.serialize()).toEqual(wireBefore);
      expect(await transaction.verifySignatures()).toBe(true);
    });
  });
});
