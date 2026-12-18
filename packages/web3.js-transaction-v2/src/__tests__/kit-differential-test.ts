import {
  AccountRole,
  type AccountSignerMeta,
  type Address,
  address,
  appendTransactionMessageInstructions,
  type Blockhash,
  createKeyPairSignerFromPrivateKeyBytes,
  createNoopSigner,
  createTransactionMessage,
  createTypedSigner,
  encodeTypedSignature,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  getTypedSignerAddress,
  type Instruction,
  type KeyPairSigner,
  ML_DSA_44_SIGNATURE_SCHEME,
  partiallySignTransactionMessageWithSigners,
  pipe,
  type ReadonlyUint8Array,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Transaction,
  type TransactionSigner,
} from '@solana/kit';
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from '@solana/web3.js';
import {beforeAll, describe, expect, it} from 'vitest';

import {MlDsa44Keypair, TransactionV2, type TypedSignature} from '../index.js';

const RECENT_BLOCKHASH = new PublicKey(
  Uint8Array.from({length: 32}, (_, index) => index + 1),
).toString() as Blockhash;
const RECIPIENT = new PublicKey(new Uint8Array(32).fill(9));
const MEMO_PROGRAM_ADDRESS = address(
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
);

let mlDsaPayer: MlDsa44Keypair;
let mlDsaCosigner: MlDsa44Keypair;
let ed25519Cosigner: Keypair;
let kitEd25519Cosigner: KeyPairSigner;

beforeAll(async () => {
  mlDsaPayer = await MlDsa44Keypair.fromSeed(new Uint8Array(32).fill(3));
  mlDsaCosigner = await MlDsa44Keypair.fromSeed(new Uint8Array(32).fill(4));
  ed25519Cosigner = await Keypair.fromSeed(new Uint8Array(32).fill(2));
  kitEd25519Cosigner = await createKeyPairSignerFromPrivateKeyBytes(
    new Uint8Array(32).fill(2),
  );
});

/**
 * A Kit typed signer that signs with `keypair`, recording the context Kit
 * passes to each call in `contexts`.
 */
async function createMlDsa44TypedSigner(
  keypair: MlDsa44Keypair,
  contexts: ReadonlyUint8Array[] = [],
) {
  return await createTypedSigner({
    publicKey: keypair.mlDsaPublicKey,
    scheme: ML_DSA_44_SIGNATURE_SCHEME,
    sign: async (message, context) => {
      contexts.push(context);
      return await keypair.signBytes(Uint8Array.from(message));
    },
  });
}

/** A Kit instruction that needs `signer` to sign. */
function kitMemo(
  signer: TransactionSigner,
): Instruction<string, readonly [AccountSignerMeta]> {
  return {
    accounts: [
      {address: signer.address, role: AccountRole.READONLY_SIGNER, signer},
    ],
    programAddress: MEMO_PROGRAM_ADDRESS,
  };
}

/** A v2 Kit transaction message that `feePayer` pays for. */
function kitMessage(
  feePayer: TransactionSigner,
  ...instructions: Instruction[]
) {
  return pipe(
    createTransactionMessage({version: 2}),
    message => setTransactionMessageFeePayerSigner(feePayer, message),
    message =>
      setTransactionMessageLifetimeUsingBlockhash(
        {blockhash: RECENT_BLOCKHASH, lastValidBlockHeight: 0n},
        message,
      ),
    message =>
      setTransactionMessageConfig({computeUnitLimit: 300_000}, message),
    message => appendTransactionMessageInstructions(instructions, message),
  );
}

function encodeWithKit(transaction: Transaction): Uint8Array {
  return Uint8Array.from(getTransactionEncoder().encode(transaction));
}

/** The bytes Kit stores in its signatures map for a typed signature. */
function toKitSignature(signature: TypedSignature | null) {
  if (signature === null) {
    return null;
  }
  return signature.scheme === 'ed25519'
    ? signature.signature
    : Uint8Array.from(
        encodeTypedSignature({
          bump: signature.bump,
          publicKey: signature.mlDsaPublicKey,
          scheme: ML_DSA_44_SIGNATURE_SCHEME,
          signature: signature.signature,
        }),
      );
}

/** The signatures of `transaction` keyed by signer address, as Kit holds them. */
function toKitSignatures(transaction: TransactionV2) {
  return Object.fromEntries(
    transaction.signatures.map(({publicKey, signature}) => [
      publicKey.toBase58(),
      toKitSignature(signature),
    ]),
  );
}

/** The signatures Kit decodes from `wire`, keyed by signer address. */
function decodeKitSignatures(wire: Uint8Array) {
  const {signatures} = getTransactionDecoder().decode(wire);
  return Object.fromEntries(
    Object.entries(signatures).map(([signer, signature]) => [
      signer,
      signature === null ? null : Uint8Array.from(signature),
    ]),
  );
}

function memo(signer: PublicKey) {
  return new TransactionInstruction({
    keys: [{isSigner: true, isWritable: false, pubkey: signer}],
    programId: new PublicKey(MEMO_PROGRAM_ADDRESS),
  });
}

function unsignedMixed() {
  return new TransactionV2({
    feePayer: mlDsaPayer.signerAddress,
    recentBlockhash: RECENT_BLOCKHASH,
  })
    .add(
      SystemProgram.transfer({
        fromPubkey: mlDsaPayer.signerAddress,
        lamports: 1_000,
        toPubkey: RECIPIENT,
      }),
      memo(ed25519Cosigner.publicKey),
    )
    .setConfig({computeUnitLimit: 300_000});
}

describe('Kit differential', () => {
  describe('signer address', () => {
    it.each([
      ['a constant seed', new Uint8Array(32).fill(3)],
      ['another constant seed', new Uint8Array(32).fill(4)],
      [
        'the Rust reference seed',
        Uint8Array.from({length: 32}, (_, index) => index),
      ],
    ])(
      'matches the address and canonical bump Kit derives from %s',
      async (_, seed) => {
        const keypair = await MlDsa44Keypair.fromSeed(seed);

        const [kitAddress, kitBump] = await getTypedSignerAddress({
          publicKey: keypair.mlDsaPublicKey,
          scheme: ML_DSA_44_SIGNATURE_SCHEME,
        });

        expect(keypair.signerAddress.toBase58()).toBe(kitAddress);
        expect(keypair.bump).toBe(kitBump);
      },
    );
  });

  describe('web3.js to Kit', () => {
    it('decodes to the same message bytes and signatures', async () => {
      const transaction = unsignedMixed();
      await transaction.sign(mlDsaPayer, ed25519Cosigner);
      const wire = transaction.serialize();

      const decoded = getTransactionDecoder().decode(wire);

      expect(Uint8Array.from(decoded.messageBytes)).toEqual(
        transaction.serializeMessage(),
      );
      expect(Object.keys(decoded.signatures)).toEqual([
        mlDsaPayer.signerAddress.toBase58(),
        ed25519Cosigner.publicKey.toBase58(),
      ]);
      expect(decodeKitSignatures(wire)).toEqual(toKitSignatures(transaction));
      expect(encodeWithKit(decoded)).toEqual(wire);
    });
  });

  describe('Kit to web3.js', () => {
    it('parses, verifies and re-serializes a transaction Kit built and signed', async () => {
      const kitPayer = await createMlDsa44TypedSigner(mlDsaPayer);
      const kitTransaction = await signTransactionMessageWithSigners(
        kitMessage(kitPayer, kitMemo(kitPayer), kitMemo(kitEd25519Cosigner)),
      );
      const wire = encodeWithKit(kitTransaction);

      const transaction = await TransactionV2.from(wire);

      expect(await transaction.verifySignatures()).toBe(true);
      expect(transaction.serialize()).toEqual(wire);
      expect(transaction.id).toBe(getSignatureFromTransaction(kitTransaction));
    });

    it('signs with the signer address as the ML-DSA-44 context', async () => {
      const contexts: ReadonlyUint8Array[] = [];
      const kitPayer = await createMlDsa44TypedSigner(mlDsaPayer, contexts);
      const kitTransaction = await signTransactionMessageWithSigners(
        kitMessage(kitPayer, kitMemo(kitPayer)),
      );

      const transaction = await TransactionV2.from(
        encodeWithKit(kitTransaction),
      );

      expect(contexts.map(context => Uint8Array.from(context))).toEqual([
        mlDsaPayer.signerAddress.toBytes(),
      ]);
      expect(kitPayer.address).toBe(mlDsaPayer.signerAddress.toBase58());
      expect(await transaction.verifySignatures()).toBe(true);
    });
  });

  describe('partially signed', () => {
    it('reads a signature Kit encodes as missing as null and re-serializes it identically', async () => {
      const kitPayer = await createMlDsa44TypedSigner(mlDsaPayer);
      const kitTransaction = await partiallySignTransactionMessageWithSigners(
        kitMessage(
          kitPayer,
          kitMemo(kitPayer),
          kitMemo(createNoopSigner(kitEd25519Cosigner.address)),
        ),
      );
      const wire = encodeWithKit(kitTransaction);

      const transaction = await TransactionV2.from(wire);

      const [payer, cosigner] = transaction.signatures;
      expect(payer?.signature?.scheme).toBe('ml-dsa-44');
      expect(cosigner?.publicKey.toBase58()).toBe(kitEd25519Cosigner.address);
      expect(cosigner?.signature).toBeNull();
      expect(transaction.serialize({requireAllSignatures: false})).toEqual(
        wire,
      );
      expect(await transaction.verifySignatures(false)).toBe(true);
    });

    it('writes a missing ML-DSA-44 signature as Kit does', async () => {
      const transaction = unsignedMixed();
      await transaction.partialSign(ed25519Cosigner);

      const wire = transaction.serialize({requireAllSignatures: false});

      const decoded = getTransactionDecoder().decode(wire);
      expect(
        decoded.signatures[mlDsaPayer.signerAddress.toBase58() as Address],
      ).toBeNull();
      expect(decodeKitSignatures(wire)).toEqual(toKitSignatures(transaction));
      expect(encodeWithKit(decoded)).toEqual(wire);
    });

    it('verifies a transaction that a Kit typed signer completes', async () => {
      const transaction = unsignedMixed();
      await transaction.partialSign(ed25519Cosigner);
      const partial = getTransactionDecoder().decode(
        transaction.serialize({requireAllSignatures: false}),
      );
      const kitPayer = await createMlDsa44TypedSigner(mlDsaPayer);

      const [payerSignature] = await kitPayer.signTransactions([
        partial as Parameters<typeof kitPayer.signTransactions>[0][number],
      ]);
      const wire = encodeWithKit({
        ...partial,
        signatures: {...partial.signatures, ...payerSignature},
      });

      const completed = await TransactionV2.from(wire);
      expect(await completed.verifySignatures()).toBe(true);
      expect(completed.serializeMessage()).toEqual(
        transaction.serializeMessage(),
      );
    });
  });

  describe('two ML-DSA-44 signers', () => {
    it('round-trips a transaction larger than 4,096 bytes that Kit built', async () => {
      const kitPayer = await createMlDsa44TypedSigner(mlDsaPayer);
      const kitCosigner = await createMlDsa44TypedSigner(mlDsaCosigner);
      const kitTransaction = await signTransactionMessageWithSigners(
        kitMessage(kitPayer, kitMemo(kitPayer), kitMemo(kitCosigner)),
      );
      const wire = encodeWithKit(kitTransaction);

      const transaction = await TransactionV2.from(wire);

      expect(wire.length).toBeGreaterThan(4096);
      expect(await transaction.verifySignatures()).toBe(true);
      expect(transaction.serialize()).toEqual(wire);
      expect(transaction.id).toBe(getSignatureFromTransaction(kitTransaction));
    });

    it('round-trips a transaction larger than 4,096 bytes that web3.js built', async () => {
      const transaction = new TransactionV2({
        feePayer: mlDsaPayer.signerAddress,
        recentBlockhash: RECENT_BLOCKHASH,
      }).add(memo(mlDsaPayer.signerAddress), memo(mlDsaCosigner.signerAddress));
      await transaction.sign(mlDsaPayer, mlDsaCosigner);
      const wire = transaction.serialize();

      const decoded = getTransactionDecoder().decode(wire);

      expect(wire.length).toBeGreaterThan(4096);
      expect(Uint8Array.from(decoded.messageBytes)).toEqual(
        transaction.serializeMessage(),
      );
      expect(decodeKitSignatures(wire)).toEqual(toKitSignatures(transaction));
      expect(encodeWithKit(decoded)).toEqual(wire);
    });
  });
});
