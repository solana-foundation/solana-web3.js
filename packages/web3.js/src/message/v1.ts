import {
  createDecoderThatConsumesEntireByteArray,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  decompileTransactionConfig,
  getTransactionConfigMask,
  getTransactionConfigValues,
  isV1ConfigEmpty,
  TRANSACTION_CONFIG_COMPUTE_UNIT_LIMIT_BIT_MASK,
  TRANSACTION_CONFIG_HEAP_SIZE_BIT_MASK,
  TRANSACTION_CONFIG_LOADED_ACCOUNTS_DATA_SIZE_LIMIT_BIT_MASK,
  TRANSACTION_CONFIG_PRIORITY_FEE_LAMPORTS_BIT_MASK,
  type Blockhash,
  type CompiledTransactionMessageWithLifetime,
  type V1CompiledTransactionMessage,
  type V1TransactionConfig,
} from '@solana/kit';

import {toLegacyInstructionFields} from '../kit-adapters/instruction-fields';
import {isKitInstruction} from '../kit-adapters/instruction-guard';
import {
  expandInstructionPlans,
  type InstructionInput,
} from '../kit-adapters/instruction-plan';
import {PublicKey} from '../publickey';
import {
  V1_MAX_ACCOUNT_ADDRESSES,
  V1_MAX_ACCOUNTS_PER_INSTRUCTION,
  V1_MAX_INSTRUCTIONS,
  V1_MAX_SIGNERS,
} from '../transaction/constants';
import {toPackedUint8Array, toUint8ArrayView} from '../utils/typed-array';
import {MessageAccountKeys} from './account-keys';
import {CompiledKeys} from './compiled-keys';
import {MessageHeader, MessageCompiledInstruction} from './index';

const MESSAGE_ENCODER = getCompiledTransactionMessageEncoder();
const MESSAGE_DECODER = createDecoderThatConsumesEntireByteArray(
  getCompiledTransactionMessageDecoder(),
);

type V1Compiled = V1CompiledTransactionMessage &
  CompiledTransactionMessageWithLifetime;

export type {V1TransactionConfig};

const TRANSACTION_CONFIG_KNOWN_BIT_MASK =
  TRANSACTION_CONFIG_PRIORITY_FEE_LAMPORTS_BIT_MASK |
  TRANSACTION_CONFIG_COMPUTE_UNIT_LIMIT_BIT_MASK |
  TRANSACTION_CONFIG_LOADED_ACCOUNTS_DATA_SIZE_LIMIT_BIT_MASK |
  TRANSACTION_CONFIG_HEAP_SIZE_BIT_MASK;

/**
 * Message constructor arguments
 */
export type MessageV1Args = {
  /** The message header, identifying signed and read-only `accountKeys` */
  header: MessageHeader;
  /** The static account keys used by this transaction */
  staticAccountKeys: PublicKey[];
  /** The hash of a recent ledger block */
  recentBlockhash: Blockhash;
  /** Instructions that will be executed in sequence and committed in one atomic transaction if all succeed. */
  compiledInstructions: MessageCompiledInstruction[];
  /** Message-level resource limits and prioritization for this transaction */
  transactionConfig?: V1TransactionConfig;
};

export type CompileV1Args = {
  payerKey: PublicKey;
  instructions: Array<InstructionInput>;
  recentBlockhash: Blockhash;
  transactionConfig?: V1TransactionConfig;
};

/**
 * A v1 transaction message (SIMD-0385).
 *
 * Compared to v0, a v1 message:
 * - carries resource limits and prioritization in a message-level
 *   {@link V1TransactionConfig} instead of Compute Budget program instructions
 *   (which are no-ops inside a v1 transaction),
 * - does not support address lookup tables,
 * - may be up to 8192 bytes when serialized as a transaction (vs. 1232), the
 *   SIMD-0742 limit that `VersionedTransaction.sign` enforces; clusters
 *   without SIMD-0742 active reject v1 transactions over 4096 bytes, and
 * - uses a message-first wire envelope when framed as a transaction.
 *
 * Fetching v1 transactions over RPC requires passing
 * `maxSupportedTransactionVersion: 1` to `getTransaction`/`getBlock`.
 */
export class MessageV1 {
  readonly header: Readonly<MessageHeader>;
  staticAccountKeys: Array<PublicKey>;
  recentBlockhash: Blockhash;
  compiledInstructions: Array<MessageCompiledInstruction>;
  /** Message-level resource limits and prioritization; `undefined` when no config values are set */
  transactionConfig?: V1TransactionConfig;

  constructor(args: MessageV1Args) {
    this.header = Object.freeze({...args.header});
    this.staticAccountKeys = args.staticAccountKeys;
    this.recentBlockhash = args.recentBlockhash;
    this.compiledInstructions = args.compiledInstructions;
    this.transactionConfig = args.transactionConfig;
  }

  get version(): 1 {
    return 1;
  }

  getAccountKeys(): MessageAccountKeys {
    return new MessageAccountKeys(this.staticAccountKeys);
  }

  isAccountSigner(index: number): boolean {
    return index < this.header.numRequiredSignatures;
  }

  isAccountWritable(index: number): boolean {
    const numSigners = this.header.numRequiredSignatures;
    const numWritableSignedAccounts =
      numSigners - this.header.numReadonlySignedAccounts;
    const numWritableUnsignedAccounts =
      this.staticAccountKeys.length -
      numSigners -
      this.header.numReadonlyUnsignedAccounts;
    return (
      index < numWritableSignedAccounts ||
      (index >= numSigners && index < numSigners + numWritableUnsignedAccounts)
    );
  }

  static compile(args: CompileV1Args): MessageV1 {
    const instructions = expandInstructionPlans(args.instructions).map(
      instruction =>
        isKitInstruction(instruction)
          ? toLegacyInstructionFields(instruction)
          : instruction,
    );
    if (instructions.length > V1_MAX_INSTRUCTIONS) {
      throw new Error(
        `Version 1 messages support at most ${V1_MAX_INSTRUCTIONS} instructions but found ${instructions.length}`,
      );
    }
    const compiledKeys = CompiledKeys.compile(instructions, args.payerKey);
    const [header, staticAccountKeys] = compiledKeys.getMessageComponents();
    if (header.numRequiredSignatures > V1_MAX_SIGNERS) {
      throw new Error(
        `Version 1 messages support at most ${V1_MAX_SIGNERS} signers but found ${header.numRequiredSignatures}`,
      );
    }
    if (staticAccountKeys.length > V1_MAX_ACCOUNT_ADDRESSES) {
      throw new Error(
        `Version 1 messages support at most ${V1_MAX_ACCOUNT_ADDRESSES} account addresses but found ${staticAccountKeys.length}`,
      );
    }
    const accountKeys = new MessageAccountKeys(staticAccountKeys);
    const compiledInstructions = accountKeys.compileInstructions(instructions);
    for (const [index, {accountKeyIndexes}] of compiledInstructions.entries()) {
      if (accountKeyIndexes.length > V1_MAX_ACCOUNTS_PER_INSTRUCTION) {
        throw new Error(
          `Version 1 messages support at most ${V1_MAX_ACCOUNTS_PER_INSTRUCTION} accounts per instruction but instruction ${index} has ${accountKeyIndexes.length}`,
        );
      }
    }
    return new MessageV1({
      header,
      staticAccountKeys,
      recentBlockhash: args.recentBlockhash,
      compiledInstructions,
      transactionConfig: args.transactionConfig,
    });
  }

  serialize(): Uint8Array {
    const transactionConfig = this.transactionConfig ?? {};
    const encoded = MESSAGE_ENCODER.encode({
      version: 1,
      configMask: getTransactionConfigMask(transactionConfig),
      configValues: getTransactionConfigValues(transactionConfig),
      header: {
        numSignerAccounts: this.header.numRequiredSignatures,
        numReadonlySignerAccounts: this.header.numReadonlySignedAccounts,
        numReadonlyNonSignerAccounts: this.header.numReadonlyUnsignedAccounts,
      },
      numStaticAccounts: this.staticAccountKeys.length,
      staticAccounts: this.staticAccountKeys.map(key => key.toBase58()),
      lifetimeToken: this.recentBlockhash,
      numInstructions: this.compiledInstructions.length,
      instructionHeaders: this.compiledInstructions.map(ix => ({
        programAccountIndex: ix.programIdIndex,
        numInstructionAccounts: ix.accountKeyIndexes.length,
        numInstructionDataBytes: ix.data.byteLength,
      })),
      instructionPayloads: this.compiledInstructions.map(ix => ({
        instructionAccountIndices: ix.accountKeyIndexes,
        instructionData: ix.data,
      })),
    });
    return toPackedUint8Array(encoded);
  }

  /** @internal Construct a {@link MessageV1} from a kit-decoded compiled message. */
  static fromCompiledMessage(decoded: V1Compiled): MessageV1 {
    const compiledInstructions = decoded.instructionHeaders.map(
      (instructionHeader, i) => {
        const payload = decoded.instructionPayloads[i];
        return {
          programIdIndex: instructionHeader.programAccountIndex,
          accountKeyIndexes: [...(payload.instructionAccountIndices ?? [])],
          data: payload.instructionData
            ? Uint8Array.from(payload.instructionData)
            : new Uint8Array(0),
        };
      },
    );
    if ((decoded.configMask & ~TRANSACTION_CONFIG_KNOWN_BIT_MASK) !== 0) {
      throw new Error('Unexpected bits set in the transaction config mask');
    }
    const decompiledConfig = decompileTransactionConfig(
      decoded.configMask,
      decoded.configValues,
    );
    const transactionConfig = isV1ConfigEmpty(decompiledConfig)
      ? undefined
      : decompiledConfig;
    return new MessageV1({
      header: {
        numRequiredSignatures: decoded.header.numSignerAccounts,
        numReadonlySignedAccounts: decoded.header.numReadonlySignerAccounts,
        numReadonlyUnsignedAccounts:
          decoded.header.numReadonlyNonSignerAccounts,
      },
      staticAccountKeys: decoded.staticAccounts.map(
        addr => new PublicKey(addr),
      ),
      recentBlockhash: decoded.lifetimeToken as Blockhash,
      compiledInstructions,
      transactionConfig,
    });
  }

  static deserialize(serializedMessage: Uint8Array): MessageV1 {
    const decoded = MESSAGE_DECODER.decode(toUint8ArrayView(serializedMessage));
    if (decoded.version !== 1) {
      throw new Error(
        decoded.version === 'legacy'
          ? 'Expected versioned message but received legacy message'
          : `Expected versioned message with version 1 but found version ${decoded.version}`,
      );
    }
    return MessageV1.fromCompiledMessage(decoded);
  }
}
