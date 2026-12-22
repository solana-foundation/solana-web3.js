import {blake3} from '@noble/hashes/blake3';
import {
  type ClientWithRpc,
  type Commitment,
  type CompiledTransactionMessageWithLifetime,
  createTransactionMessage,
  decompileTransactionMessage,
  ED25519_SIGNATURE_SCHEME,
  encodeTypedSignature,
  estimateAndSetResourceLimitsFactory,
  estimateResourceLimitsFactory,
  getBase16Decoder,
  getCompiledTransactionMessageDecoder,
  getTypedSignatureLength,
  ML_DSA_44_SIGNATURE_SCHEME,
  type ReadonlyUint8Array,
  type ResourceLimitsEstimate,
  setTransactionMessageConfig,
  type SimulateTransactionApi,
  type Slot,
  type V2CompiledTransactionMessage,
} from '@solana/kit';
import {
  type Blockhash,
  type CompileV1Args,
  type Keypair,
  MessageV1,
  type PublicKey,
  type SerializableTransactionV2,
  type SerializeConfig,
  TransactionMessage,
  type V1TransactionConfig,
} from '@solana/web3.js';
import {ML_DSA_44} from '@solana/web3.js-signature-schemes';

import {
  createMlDsa44SignerAddress,
  MlDsa44Keypair,
} from './ml-dsa-44-keypair.js';

/** A maximum size in bytes that a serialized v2 transaction may have. */
export type TransactionV2SizeLimit = 4096 | 8192 | 12288;

/** Every value {@link TransactionV2SizeLimit} allows. */
export const TRANSACTION_V2_SIZE_LIMITS: ReadonlyArray<TransactionV2SizeLimit> =
  /* @__PURE__ */ Object.freeze([4096, 8192, 12288]);

/**
 * The size limit of a {@link TransactionV2} that sets none: the 8,192 bytes
 * SIMD-0742 proposes.
 */
export const DEFAULT_TRANSACTION_V2_SIZE_LIMIT: TransactionV2SizeLimit = 8192;

const MAX_SIGNERS = 12;
const MAX_ACCOUNT_ADDRESSES = 64;
const MAX_INSTRUCTIONS = 64;
const MAX_ACCOUNTS_PER_INSTRUCTION = 255;
const V1_VERSION_BYTE = 0x81;
const V2_VERSION_BYTE = 0x82;
const ED25519_SIGNATURE_LENGTH = 64;
const MAX_U32 = 0xffff_ffff;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;
const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;
const MIN_COMPUTE_UNIT_BUFFER = 300;
const COMPUTE_UNIT_MARGIN_CAP = 500_000;
const MAX_COMPUTE_UNIT_MARGIN = 0.1;
const MIN_COMPUTE_UNIT_MARGIN = 0.02;

const MESSAGE_DECODER = getCompiledTransactionMessageDecoder();
const TRANSACTION_ID_PREFIX = new TextEncoder().encode('solana-tx-message-v1');

type InstructionInput = CompileV1Args['instructions'][number];

/**
 * A signature of one required signer of a v2 transaction, tagged with its
 * signature scheme. An ML-DSA-44 signature carries the public key and bump
 * that derive its signer's address.
 */
export type TypedSignature =
  | {
      readonly scheme: 'ed25519';
      /** 64-byte Ed25519 signature */
      readonly signature: Uint8Array;
    }
  | {
      readonly scheme: 'ml-dsa-44';
      /** Bump of the signer address derived from `mlDsaPublicKey` */
      readonly bump: number;
      /** 1,312-byte ML-DSA-44 public key */
      readonly mlDsaPublicKey: Uint8Array;
      /** 2,420-byte ML-DSA-44 signature */
      readonly signature: Uint8Array;
    };

/** An Ed25519 signer, such as a web3.js `Keypair`. */
export type Ed25519Signer = Pick<Keypair, 'publicKey' | 'signBytes'>;

/** A signer that {@link TransactionV2.sign} and {@link TransactionV2.partialSign} accept. */
export type TransactionV2Signer = Ed25519Signer | MlDsa44Keypair;

/** Constructor fields of a {@link TransactionV2}. */
export type TransactionV2Ctor = {
  /** The transaction fee payer */
  feePayer?: PublicKey;
  /** A recent blockhash */
  recentBlockhash?: Blockhash;
  /**
   * Maximum size in bytes of the serialized transaction (default:
   * {@link DEFAULT_TRANSACTION_V2_SIZE_LIMIT})
   */
  sizeLimit?: TransactionV2SizeLimit;
};

/** A serialized v2 message and the addresses of its required signers. */
type SignableMessage = {
  /** Message bytes, opening with the 0x82 version byte */
  bytes: Uint8Array;
  signers: PublicKey[];
};

/**
 * A v2 transaction (SIMD-0759): a v1 transaction (SIMD-0385) whose signers
 * may each sign with Ed25519 or ML-DSA-44.
 *
 * The message is a v1 message whose version byte is 0x82, followed by one
 * typed signature per required signer in address order.
 *
 * The bytes each signer signs are exactly the message bytes
 * {@link TransactionV2.serialize} writes. A change to the message bytes,
 * through the fee payer, blockhash, instructions or config, discards every
 * signature. A transaction read with {@link TransactionV2.from} keeps its
 * original message bytes until one of those is set, so co-signers sign what
 * the other signers signed.
 */
export class TransactionV2 implements SerializableTransactionV2 {
  #feePayer?: PublicKey;
  /** First signer of the latest `sign` call, which pays when `#feePayer` is unset */
  #implicitFeePayer?: PublicKey;
  #recentBlockhash?: Blockhash;
  #instructions: InstructionInput[] = [];
  #config?: V1TransactionConfig;
  /** The message that the entries of `#signatures` sign */
  #message?: SignableMessage;
  /**
   * Whether `#message` holds bytes read by `from` that must not be recompiled
   * until a field is set
   */
  #preserved = false;
  #signatures: Array<TypedSignature | null> = [];
  readonly #sizeLimit: TransactionV2SizeLimit;

  /**
   * @throws if `opts.sizeLimit` is not one of
   * {@link TRANSACTION_V2_SIZE_LIMITS}.
   */
  constructor(opts?: TransactionV2Ctor) {
    this.#sizeLimit = toSizeLimit(opts?.sizeLimit);
    this.#feePayer = opts?.feePayer;
    this.#recentBlockhash = opts?.recentBlockhash;
  }

  /** The transaction version, which is always 2 */
  get version(): 2 {
    return 2;
  }

  /** Maximum size in bytes of the serialized transaction */
  get sizeLimit(): TransactionV2SizeLimit {
    return this.#sizeLimit;
  }

  /**
   * The fee payer set on this transaction. While it is `undefined`, the first
   * signer of the latest {@link TransactionV2.sign} call pays the fee.
   */
  get feePayer(): PublicKey | undefined {
    return this.#feePayer;
  }

  set feePayer(feePayer: PublicKey | undefined) {
    this.#invalidate();
    this.#feePayer = feePayer;
  }

  /** A recent blockhash */
  get recentBlockhash(): Blockhash | undefined {
    return this.#recentBlockhash;
  }

  set recentBlockhash(recentBlockhash: Blockhash | undefined) {
    this.#invalidate();
    this.#recentBlockhash = recentBlockhash;
  }

  /**
   * The transaction ID of sRFC 19 (draft), "Solana transaction IDs": the
   * BLAKE3 hash of `"solana-tx-message-v1"` followed by the message bytes,
   * as 64 lowercase hexadecimal characters.
   *
   * The ID identifies the message, so it is known before anyone signs and
   * signing leaves it unchanged. The sRFC is a draft, so the hash, the
   * hexadecimal text format and how RPC methods accept the ID may change.
   *
   * Throws until the transaction has a fee payer and a recent blockhash.
   */
  get id(): string {
    const {bytes} = this.#compile();
    const input = new Uint8Array(TRANSACTION_ID_PREFIX.length + bytes.length);
    input.set(TRANSACTION_ID_PREFIX);
    input.set(bytes, TRANSACTION_ID_PREFIX.length);
    return getBase16Decoder().decode(blake3(input));
  }

  /**
   * The message as a {@link MessageV1}, for read-only inspection of its
   * header, accounts, instructions and config.
   *
   * Its `serialize()` returns the v1 encoding, which opens with 0x81 and is
   * not what signers sign. Use {@link TransactionV2.serializeMessage} for the
   * signed bytes.
   *
   * Throws until the transaction has a fee payer and a recent blockhash.
   */
  get message(): MessageV1 {
    const bytes = Uint8Array.from(this.#compile().bytes);
    bytes[0] = V1_VERSION_BYTE;
    return MessageV1.deserialize(bytes);
  }

  /**
   * The required signers in address order, fee payer first, with the
   * signature of each or `null` where it is missing.
   *
   * Throws until the transaction has a fee payer and a recent blockhash.
   */
  get signatures(): Array<{
    publicKey: PublicKey;
    signature: TypedSignature | null;
  }> {
    const {signers} = this.#compile();
    return signers.map((publicKey, index) => {
      const signature = this.#signatures[index];
      return {
        publicKey,
        signature: signature ? copySignature(signature) : null,
      };
    });
  }

  /**
   * Add one or more instructions to this transaction.
   *
   * Accepts what `MessageV1.compile` accepts: web3.js and Kit instructions
   * and single-transaction instruction plans.
   */
  add(...items: Array<InstructionInput>): this {
    if (items.length === 0) {
      throw new Error('No instructions');
    }
    this.#invalidate();
    this.#instructions.push(...items);
    return this;
  }

  /**
   * Set the maximum number of compute units the transaction may consume, or
   * unset it with `undefined`, keeping the other config values. A v1 or v2
   * transaction without a compute unit limit is budgeted zero compute units.
   *
   * Throws Kit's `SolanaError`, leaving the transaction unchanged, unless the
   * limit is an integer from 0 to 1,400,000.
   */
  setComputeUnitLimit(computeUnitLimit: number | undefined): this {
    return this.#updateConfig({computeUnitLimit});
  }

  /**
   * Set the maximum number of bytes of account data the transaction may
   * load, or unset it with `undefined`, keeping the other config values. A v1
   * or v2 transaction without a loaded accounts data size limit is budgeted
   * zero bytes of loaded account data.
   *
   * Throws, leaving the transaction unchanged, unless the limit is an integer
   * from 0 to 2^32 - 1.
   */
  setLoadedAccountsDataSizeLimit(
    loadedAccountsDataSizeLimit: number | undefined,
  ): this {
    return this.#updateConfig({loadedAccountsDataSizeLimit});
  }

  /**
   * Set the priority fee, a total in lamports for the whole transaction
   * rather than a price per compute unit, or unset it with `undefined`,
   * keeping the other config values. A transaction without one pays no
   * priority fee.
   *
   * Throws, leaving the transaction unchanged, unless the fee is a bigint
   * from 0 to 2^64 - 1.
   */
  setPriorityFeeLamports(priorityFeeLamports: bigint | undefined): this {
    return this.#updateConfig({priorityFeeLamports});
  }

  /**
   * Set the heap frame size in bytes for the transaction's execution, or
   * unset it with `undefined`, keeping the other config values.
   *
   * Throws Kit's `SolanaError`, leaving the transaction unchanged, unless the
   * size is a multiple of 1,024 from 32 KiB to 256 KiB.
   */
  setHeapSize(heapSize: number | undefined): this {
    return this.#updateConfig({heapSize});
  }

  /**
   * Estimate the compute unit limit and loaded accounts data size limit by
   * simulating the transaction over RPC, and set them in the config. The RPC
   * must support v2 transactions.
   *
   * A limit that is unset, 0 (the provisory value) or, for compute units,
   * 1,400,000 (the maximum) is replaced by its estimate. Any other limit is
   * kept, as are the other config values, and when both limits are kept the
   * RPC is not called. The compute unit limit is the compute units the
   * simulation consumed plus headroom; the loaded accounts data size limit is
   * the size the simulation loaded.
   *
   * The simulation does not verify signatures, so the transaction needs none,
   * and a change to the config discards them: estimate before signing.
   *
   * Throws until the transaction has a fee payer and a recent blockhash, and
   * when it changes before the simulation completes. Throws before
   * simulating when the config holds a value its setter would reject, as a
   * transaction read with {@link TransactionV2.from} may. Kit's errors, such
   * as for a failed simulation, propagate.
   *
   * @param client A Kit client with an `rpc`, such as a web3.js `Connection`
   * @param config `commitment` and `minContextSlot` are passed to
   * `simulateTransaction`, and `abortSignal` cancels the request
   * @param config.getComputeUnitLimitFromEstimate Returns the compute unit
   * limit for the compute units the simulation consumed; its result is
   * rounded up and capped at 1,400,000. By default it adds the greater of 300
   * compute units and a margin that falls linearly from 10% to 2% at 500,000
   * compute units and above.
   */
  async estimateAndSetResourceLimits(
    client: ClientWithRpc<SimulateTransactionApi>,
    config?: {
      abortSignal?: AbortSignal;
      commitment?: Commitment;
      getComputeUnitLimitFromEstimate?: (
        estimatedComputeUnits: number,
      ) => number;
      minContextSlot?: Slot;
    },
  ): Promise<this> {
    const message = this.#compile();
    if (this.#config !== undefined) {
      assertValidConfig(this.#config);
    }
    const kitMessage = decompileTransactionMessage(
      MESSAGE_DECODER.decode(message.bytes) as V2CompiledTransactionMessage &
        CompiledTransactionMessageWithLifetime,
    );
    const {
      getComputeUnitLimitFromEstimate = getDefaultComputeUnitLimitFromEstimate,
      ...simulateConfig
    } = config ?? {};
    const estimateResourceLimits = estimateResourceLimitsFactory({
      rpc: client.rpc,
    });
    const estimated = await estimateAndSetResourceLimitsFactory(
      async (transactionMessage, estimateConfig) => {
        const estimate = await estimateResourceLimits(
          transactionMessage,
          estimateConfig,
        );
        return {
          ...estimate,
          computeUnitLimit: Math.min(
            MAX_COMPUTE_UNIT_LIMIT,
            Math.ceil(
              getComputeUnitLimitFromEstimate(estimate.computeUnitLimit),
            ),
          ),
        } as ResourceLimitsEstimate<typeof transactionMessage>;
      },
    )(kitMessage, simulateConfig);
    this.#assertUnchanged(
      message,
      'Transaction changed while its resource limits were being estimated',
    );
    if (estimated !== kitMessage) {
      this.#updateConfig(estimated.config ?? {});
    }
    return this;
  }

  /** The message bytes that every signer signs, opening with 0x82. */
  serializeMessage(): Uint8Array {
    return Uint8Array.from(this.#compile().bytes);
  }

  /**
   * Sign the transaction with the given signers, discarding any signatures
   * it already has. They are discarded before signing starts, so they are
   * gone even when signing then fails.
   *
   * While {@link TransactionV2.feePayer} is unset, the first signer of the
   * latest `sign` call pays the fee. `feePayer` itself stays `undefined`.
   */
  async sign(...signers: Array<TransactionV2Signer>): Promise<void> {
    const [first] = signers;
    if (first === undefined) {
      throw new Error('No signers');
    }
    this.#implicitFeePayer = getSignerAddress(first);
    this.#signatures = [];
    const message = this.#compile();
    const signed = await signAll(message, resolveSigners(message, signers));
    this.#assertUnchanged(message);
    for (const [index, signature] of signed) {
      this.#signatures[index] = signature;
    }
  }

  /**
   * Add the signatures of the given signers, keeping those the transaction
   * already has. Every signer must be the fee payer or a signer an
   * instruction requires.
   */
  async partialSign(...signers: Array<TransactionV2Signer>): Promise<void> {
    if (signers.length === 0) {
      throw new Error('No signers');
    }
    const message = this.#compile();
    const signed = await signAll(message, resolveSigners(message, signers));
    this.#assertUnchanged(message);
    for (const [index, signature] of signed) {
      this.#signatures[index] = signature;
    }
  }

  /**
   * Add an externally created signature for a required signer.
   *
   * An ML-DSA-44 signature is rejected unless its public key and bump derive
   * `signer`. It must be made with the pure ML-DSA variant over
   * {@link TransactionV2.serializeMessage} with the 32 bytes of `signer` as
   * its context string, as {@link MlDsa44Keypair.signBytes} does. An Ed25519
   * signature of 64 zero bytes is rejected, as the wire format uses it to mark
   * a missing signature. The signature itself is checked by
   * {@link TransactionV2.verifySignatures}.
   */
  async addSignature(
    signer: PublicKey,
    signature: TypedSignature,
  ): Promise<void> {
    const message = this.#compile();
    const index = message.signers.findIndex(key => key.equals(signer));
    if (index < 0) {
      throw new Error(`unknown signer: ${signer.toBase58()}`);
    }
    const copy = copySignature(signature);
    await assertTypedSignatureMatchesSigner(copy, signer);
    this.#assertUnchanged(message);
    this.#signatures[index] = copy;
  }

  /**
   * Verify every signature the transaction has against its message.
   *
   * @param requireAllSignatures Also fail when a signature is missing
   * (default: true)
   */
  async verifySignatures(requireAllSignatures = true): Promise<boolean> {
    const {bytes, signers} = this.#compile();
    for (const [index, signer] of signers.entries()) {
      const signature = this.#signatures[index];
      if (signature == null) {
        if (requireAllSignatures) {
          return false;
        }
      } else if (!(await verifyTypedSignature(signature, signer, bytes))) {
        return false;
      }
    }
    return true;
  }

  /**
   * Serialize the transaction in the v2 wire format.
   *
   * A missing signature is written as an Ed25519 typed signature of 64 zero
   * bytes, whatever scheme its signer uses, which {@link TransactionV2.from}
   * reads back as missing.
   *
   * Throws when the result exceeds {@link TransactionV2.sizeLimit}, or, unless
   * `config.requireAllSignatures` is `false`, when any required signer has not
   * signed. It does not verify the signatures; call
   * {@link TransactionV2.verifySignatures} first for that.
   *
   * @param config.requireAllSignatures Require a signature from every
   * required signer (default: true)
   */
  serialize(
    config?: Pick<SerializeConfig, 'requireAllSignatures'>,
  ): Uint8Array {
    const {bytes, signers} = this.#compile();
    const missing = signers.filter((_, index) => !this.#signatures[index]);
    if (missing.length > 0 && (config?.requireAllSignatures ?? true)) {
      throw new Error(
        `Missing signature for signer(s) [${missing.map(key => key.toBase58()).join(', ')}]`,
      );
    }
    const entries = signers.map((_, index) =>
      encodeTypedSignatureEntry(this.#signatures[index] ?? null),
    );
    const length = entries.reduce(
      (total, entry) => total + entry.length,
      bytes.length,
    );
    if (length > this.#sizeLimit) {
      throw new Error(
        `Transaction too large: ${length} > ${this.#sizeLimit} bytes`,
      );
    }
    const wireTransaction = new Uint8Array(length);
    wireTransaction.set(bytes);
    let offset = bytes.length;
    for (const entry of entries) {
      wireTransaction.set(entry, offset);
      offset += entry.length;
    }
    return wireTransaction;
  }

  /**
   * Parse a v2 wire transaction.
   *
   * The result keeps the original message bytes, so signing it signs the
   * same bytes and it serializes back to the same bytes. An Ed25519 typed
   * signature of 64 zero bytes is read as a missing signature.
   *
   * @param opts.sizeLimit Maximum size in bytes of `wireTransaction` and of
   * the result when serialized (default:
   * {@link DEFAULT_TRANSACTION_V2_SIZE_LIMIT})
   * @throws if `opts.sizeLimit` is not one of
   * {@link TRANSACTION_V2_SIZE_LIMITS}.
   */
  static async from(
    wireTransaction: Uint8Array,
    opts?: Pick<TransactionV2Ctor, 'sizeLimit'>,
  ): Promise<TransactionV2> {
    const sizeLimit = toSizeLimit(opts?.sizeLimit);
    // Parsing awaits between entries, so it reads a copy that the caller
    // cannot change meanwhile.
    const wire = Uint8Array.from(wireTransaction);
    if (wire.length > sizeLimit) {
      throw new Error(
        `Transaction too large: ${wire.length} > ${sizeLimit} bytes`,
      );
    }
    if (wire[0] !== V2_VERSION_BYTE) {
      throw new Error(
        `Expected v2 transaction version byte 0x82 but found 0x${(wire[0] ?? 0).toString(16).padStart(2, '0')}`,
      );
    }
    const [, messageLength] = MESSAGE_DECODER.read(wire, 0);
    // The message is encoded exactly as a v1 message apart from its version
    // byte, so it is read as a v1 message.
    const v1Bytes = wire.slice(0, messageLength);
    v1Bytes[0] = V1_VERSION_BYTE;
    const message = MessageV1.deserialize(v1Bytes);
    assertMessageLimits(message);
    const {numRequiredSignatures} = message.header;
    if (message.staticAccountKeys.length < numRequiredSignatures) {
      throw new Error('Message has fewer addresses than required signatures');
    }
    const {staticAccountKeys} = message;
    const duplicate = staticAccountKeys.find(
      (address, index) =>
        staticAccountKeys.findIndex(key => key.equals(address)) !== index,
    );
    if (duplicate) {
      throw new Error(`Duplicate address ${duplicate.toBase58()}`);
    }
    const signers = staticAccountKeys.slice(0, numRequiredSignatures);

    const signatures: Array<TypedSignature | null> = [];
    let offset = messageLength;
    for (const [index, signer] of signers.entries()) {
      const [signature, next] = decodeTypedSignature(wire, offset, index);
      if (signature) {
        await assertTypedSignatureMatchesSigner(signature, signer);
      }
      signatures.push(signature);
      offset = next;
    }
    if (offset !== wire.length) {
      throw new Error(
        `Found ${wire.length - offset} trailing bytes after the typed signatures`,
      );
    }

    // Recompiling decompiled fields can reorder accounts, so they are only
    // compiled once a field is set, and the signatures are kept only if the
    // recompiled bytes are identical.
    const decompiled = TransactionMessage.decompile(message);
    const transaction = new TransactionV2({
      feePayer: decompiled.payerKey,
      recentBlockhash: decompiled.recentBlockhash,
      sizeLimit,
    });
    transaction.#instructions = decompiled.instructions;
    transaction.#config = decompiled.transactionConfig;
    transaction.#message = {bytes: wire.slice(0, messageLength), signers};
    transaction.#preserved = true;
    transaction.#signatures = signatures;
    return transaction;
  }

  /**
   * Checks `values` and merges them into the config, keeping the values they
   * do not name. A value of `undefined` leaves no trace in the message bytes,
   * which encode only the config values that are defined.
   */
  #updateConfig(values: V1TransactionConfig): this {
    assertValidConfig(values);
    this.#invalidate();
    this.#config = {...this.#config, ...values};
    return this;
  }

  /**
   * Makes the next `#compile` recompile the message from its fields, which
   * discards the signatures if the bytes change.
   */
  #invalidate() {
    this.#preserved = false;
  }

  /**
   * Throws `error` if the message is no longer `message`, so a signature or
   * estimate made over it while awaiting is not stored against a different
   * message.
   */
  #assertUnchanged(
    message: SignableMessage,
    error = 'Transaction changed while it was being signed',
  ) {
    if (this.#compile() !== message) {
      throw new Error(error);
    }
  }

  /**
   * Returns the message the signatures are over. A built transaction is
   * recompiled on every call so that changes to instruction objects it holds
   * are seen; when the bytes differ from those signed, the signatures are
   * discarded.
   */
  #compile(): SignableMessage {
    if (this.#preserved && this.#message) {
      return this.#message;
    }
    if (!this.#recentBlockhash) {
      throw new Error('Transaction recentBlockhash required');
    }
    const payerKey = this.#feePayer ?? this.#implicitFeePayer;
    if (!payerKey) {
      throw new Error('Transaction fee payer required');
    }
    const message = MessageV1.compile({
      instructions: this.#instructions,
      payerKey,
      recentBlockhash: this.#recentBlockhash,
      transactionConfig: this.#config,
    });
    assertMessageLimits(message);
    const {numRequiredSignatures} = message.header;
    const bytes = message.serialize();
    bytes[0] = V2_VERSION_BYTE;
    if (!this.#message || !equalBytes(this.#message.bytes, bytes)) {
      this.#message = {
        bytes,
        signers: message.staticAccountKeys.slice(0, numRequiredSignatures),
      };
      this.#signatures = this.#message.signers.map(() => null);
    }
    return this.#message;
  }
}

async function signAll(
  message: SignableMessage,
  indexed: ReadonlyArray<[number, TransactionV2Signer]>,
): Promise<Array<[number, TypedSignature]>> {
  const signed: Array<[number, TypedSignature]> = [];
  for (const [index, signer] of indexed) {
    signed.push([index, await signTyped(signer, message.bytes)]);
  }
  return signed;
}

/**
 * Pairs each distinct signer with the index of its address among the
 * message's required signers, throwing for a signer that is not required.
 */
function resolveSigners(
  message: SignableMessage,
  signers: ReadonlyArray<TransactionV2Signer>,
): Array<[number, TransactionV2Signer]> {
  const indexed: Array<[number, TransactionV2Signer]> = [];
  for (const signer of signers) {
    const address = getSignerAddress(signer);
    const index = message.signers.findIndex(key => key.equals(address));
    if (index < 0) {
      throw new Error(`unknown signer: ${address.toBase58()}`);
    }
    if (!indexed.some(([seen]) => seen === index)) {
      indexed.push([index, signer]);
    }
  }
  return indexed;
}

function getSignerAddress(signer: TransactionV2Signer): PublicKey {
  return signer instanceof MlDsa44Keypair
    ? signer.signerAddress
    : signer.publicKey;
}

async function signTyped(
  signer: TransactionV2Signer,
  message: Uint8Array,
): Promise<TypedSignature> {
  if (signer instanceof MlDsa44Keypair) {
    return {
      bump: signer.bump,
      mlDsaPublicKey: signer.mlDsaPublicKey,
      scheme: 'ml-dsa-44',
      signature: await signer.signBytes(message),
    };
  }
  const signature = Uint8Array.from(
    await signer.signBytes(Uint8Array.from(message)),
  );
  assertEd25519Signature(signature);
  return {scheme: 'ed25519', signature};
}

/**
 * Returns `estimatedComputeUnits` plus the headroom that
 * `@solana/kit-plugin-rpc` applies by default.
 */
function getDefaultComputeUnitLimitFromEstimate(
  estimatedComputeUnits: number,
): number {
  const progress = Math.min(estimatedComputeUnits / COMPUTE_UNIT_MARGIN_CAP, 1);
  const margin =
    MAX_COMPUTE_UNIT_MARGIN -
    (MAX_COMPUTE_UNIT_MARGIN - MIN_COMPUTE_UNIT_MARGIN) * progress;
  return (
    estimatedComputeUnits +
    Math.max(MIN_COMPUTE_UNIT_BUFFER, Math.ceil(estimatedComputeUnits * margin))
  );
}

function toSizeLimit(sizeLimit: number | undefined): TransactionV2SizeLimit {
  if (sizeLimit === undefined) {
    return DEFAULT_TRANSACTION_V2_SIZE_LIMIT;
  }
  if (
    !(TRANSACTION_V2_SIZE_LIMITS as ReadonlyArray<number>).includes(sizeLimit)
  ) {
    throw new Error(
      `Transaction size limit must be one of ${TRANSACTION_V2_SIZE_LIMITS.join(', ')} but found ${sizeLimit}`,
    );
  }
  return sizeLimit as TransactionV2SizeLimit;
}

/**
 * Checks that every value of `config` is one the message can carry as
 * written, leaving `computeUnitLimit` and `heapSize` to Kit's checks.
 */
function assertValidConfig(config: V1TransactionConfig) {
  setTransactionMessageConfig(config, createTransactionMessage({version: 2}));
  const {loadedAccountsDataSizeLimit, priorityFeeLamports} = config;
  if (
    loadedAccountsDataSizeLimit !== undefined &&
    !(
      Number.isInteger(loadedAccountsDataSizeLimit) &&
      loadedAccountsDataSizeLimit >= 0 &&
      loadedAccountsDataSizeLimit <= MAX_U32
    )
  ) {
    throw new Error(
      `loadedAccountsDataSizeLimit must be an integer from 0 to ${MAX_U32} but found ${String(loadedAccountsDataSizeLimit)}`,
    );
  }
  if (
    priorityFeeLamports !== undefined &&
    !(
      typeof priorityFeeLamports === 'bigint' &&
      priorityFeeLamports >= 0n &&
      priorityFeeLamports <= MAX_U64
    )
  ) {
    throw new Error(
      `priorityFeeLamports must be a bigint from 0 to ${MAX_U64} but found ${String(priorityFeeLamports)}`,
    );
  }
}

/**
 * Checks the limits that v1 and v2 messages share: 1 to 12 signers, and at
 * most 64 account addresses, 64 instructions and 255 accounts per
 * instruction.
 */
function assertMessageLimits(message: MessageV1) {
  const {header, staticAccountKeys, compiledInstructions} = message;
  const signerCount = header.numRequiredSignatures;
  if (signerCount < 1 || signerCount > MAX_SIGNERS) {
    throw new Error(
      `v2 transactions require 1 to ${MAX_SIGNERS} signers but found ${signerCount}`,
    );
  }
  if (staticAccountKeys.length > MAX_ACCOUNT_ADDRESSES) {
    throw new Error(
      `v2 transactions support at most ${MAX_ACCOUNT_ADDRESSES} account addresses but found ${staticAccountKeys.length}`,
    );
  }
  if (compiledInstructions.length > MAX_INSTRUCTIONS) {
    throw new Error(
      `v2 transactions support at most ${MAX_INSTRUCTIONS} instructions but found ${compiledInstructions.length}`,
    );
  }
  for (const [index, {accountKeyIndexes}] of compiledInstructions.entries()) {
    if (accountKeyIndexes.length > MAX_ACCOUNTS_PER_INSTRUCTION) {
      throw new Error(
        `v2 transactions support at most ${MAX_ACCOUNTS_PER_INSTRUCTION} accounts per instruction but instruction ${index} has ${accountKeyIndexes.length}`,
      );
    }
  }
}

function assertLength(bytes: Uint8Array, length: number, name: string) {
  if (bytes.length !== length) {
    throw new Error(
      `${name} must be ${length} bytes but found ${bytes.length}`,
    );
  }
}

/**
 * Checks that an Ed25519 signature is 64 bytes and not all zeros, which the
 * wire format reserves for a missing signature.
 */
function assertEd25519Signature(signature: Uint8Array) {
  assertLength(signature, ED25519_SIGNATURE_LENGTH, 'Ed25519 signature');
  if (signature.every(byte => byte === 0)) {
    throw new Error(
      'An Ed25519 signature of 64 zero bytes marks a missing signature',
    );
  }
}

/**
 * Checks the sizes of a typed signature and, for ML-DSA-44, that its public
 * key and bump derive the signer's address.
 */
async function assertTypedSignatureMatchesSigner(
  signature: TypedSignature,
  signer: PublicKey,
) {
  if (signature.scheme === 'ed25519') {
    assertEd25519Signature(signature.signature);
    return;
  }
  assertLength(
    signature.mlDsaPublicKey,
    ML_DSA_44.publicKeyLength,
    'ML-DSA-44 public key',
  );
  assertLength(
    signature.signature,
    ML_DSA_44.signatureLength,
    'ML-DSA-44 signature',
  );
  if (
    !Number.isInteger(signature.bump) ||
    signature.bump < 0 ||
    signature.bump > 255
  ) {
    throw new Error(`Invalid bump ${signature.bump}`);
  }
  let derived: PublicKey | undefined;
  try {
    derived = await createMlDsa44SignerAddress(
      signature.mlDsaPublicKey,
      signature.bump,
    );
  } catch {
    // An on-curve derivation is not a typed signer address.
  }
  if (!derived?.equals(signer)) {
    throw new Error(
      `ML-DSA-44 public key and bump ${signature.bump} do not derive signer ${signer.toBase58()}`,
    );
  }
}

async function verifyTypedSignature(
  signature: TypedSignature,
  signer: PublicKey,
  message: Uint8Array,
): Promise<boolean> {
  if (signature.scheme === 'ml-dsa-44') {
    return await ML_DSA_44.verify(
      signature.signature,
      message,
      signature.mlDsaPublicKey,
      signer.toBytes(),
    );
  }
  try {
    return await signer.verifySignature(signature.signature, message);
  } catch {
    // WebCrypto refuses to import an address that is not a curve point.
    return false;
  }
}

/**
 * Encodes a typed signature, writing a missing one as an Ed25519 typed
 * signature of 64 zero bytes.
 */
function encodeTypedSignatureEntry(
  signature: TypedSignature | null,
): ReadonlyUint8Array {
  if (signature?.scheme === 'ml-dsa-44') {
    return encodeTypedSignature({
      bump: signature.bump,
      publicKey: signature.mlDsaPublicKey,
      scheme: ML_DSA_44_SIGNATURE_SCHEME,
      signature: signature.signature,
    });
  }
  const entry = new Uint8Array(
    getTypedSignatureLength(ED25519_SIGNATURE_SCHEME),
  );
  entry[0] = ED25519_SIGNATURE_SCHEME;
  if (signature) {
    entry.set(signature.signature, 1);
  }
  return entry;
}

/**
 * Decodes the typed signature at `offset`, returning `null` for an Ed25519
 * typed signature of 64 zero bytes, which marks a missing signature.
 */
function decodeTypedSignature(
  bytes: Uint8Array,
  offset: number,
  index: number,
): [TypedSignature | null, number] {
  const scheme = bytes[offset];
  if (scheme === undefined) {
    throw new Error(`Typed signature ${index} is missing`);
  }
  if (
    scheme !== ED25519_SIGNATURE_SCHEME &&
    scheme !== ML_DSA_44_SIGNATURE_SCHEME
  ) {
    throw new Error(
      `Typed signature ${index} has unknown signature scheme 0x${scheme.toString(16).padStart(2, '0')}`,
    );
  }
  const end = offset + getTypedSignatureLength(scheme);
  if (end > bytes.length) {
    throw new Error(`Typed signature ${index} is truncated`);
  }
  if (scheme === ED25519_SIGNATURE_SCHEME) {
    const signature = bytes.slice(offset + 1, end);
    return [
      signature.some(byte => byte !== 0)
        ? {scheme: 'ed25519', signature}
        : null,
      end,
    ];
  }
  const publicKeyStart = offset + 2;
  const signatureStart = publicKeyStart + ML_DSA_44.publicKeyLength;
  return [
    {
      bump: bytes[offset + 1]!,
      mlDsaPublicKey: bytes.slice(publicKeyStart, signatureStart),
      scheme: 'ml-dsa-44',
      signature: bytes.slice(signatureStart, end),
    },
    end,
  ];
}

function copySignature(signature: TypedSignature): TypedSignature {
  return signature.scheme === 'ed25519'
    ? {scheme: 'ed25519', signature: Uint8Array.from(signature.signature)}
    : {
        bump: signature.bump,
        mlDsaPublicKey: Uint8Array.from(signature.mlDsaPublicKey),
        scheme: 'ml-dsa-44',
        signature: Uint8Array.from(signature.signature),
      };
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.length === right.length &&
    left.every((byte, index) => byte === right[index])
  );
}
