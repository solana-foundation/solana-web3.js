import type {ReadonlyUint8Array, SignatureBytes} from '@solana/kit';
import type {WalletSigner, WalletStatus} from '@solana/kit-plugin-wallet';
import type {
  SolanaSignInInput,
  SolanaSignInOutput,
  SolanaSignOffchainMessageInput,
  SolanaSignOffchainMessageOutput,
  SolanaTransactionVersion,
} from '@solana/wallet-standard-features';
import type {
  Connection,
  PublicKey,
  SendOptions,
  SerializableTransactionV2,
  Signer,
  Transaction,
  TransactionSignature,
  VersionedTransaction,
} from '@solana/web3.js';
import type {UiWallet, UiWalletAccount} from '@wallet-standard/ui';

import type {SolanaSignatureScheme, SolanaTypedSigner} from './typed-signer.js';

export type {SolanaSignInInput, SolanaSignInOutput, UiWallet, UiWalletAccount};

/**
 * Transaction versions the connected account accepts on every signing path it exposes.
 * Check for the version you intend to send rather than assuming a ceiling.
 */
export type SupportedTransactionVersions = ReadonlySet<
  SolanaTransactionVersion | 2
>;

/** A transaction the wallet operations accept. A v2 transaction (SIMD-0759) is experimental. */
export type WalletTransaction =
  | Transaction
  | VersionedTransaction
  | SerializableTransactionV2;

export interface SignOffchainMessageOptions {
  /** Required signers, 32 bytes each, including the connected account's; defaults to the connected account's. They are public keys in a version 1 message and addresses in a version 2 message. */
  requiredSigners?: SolanaSignOffchainMessageInput['requiredSigners'];
  /** Offchain message version; defaults to `1`. An ML-DSA-44 account signs only version `2`. */
  version?: 1;
}

/** Options for signing a version 2 offchain message. */
export type SignOffchainMessageV2Options = Omit<
  SignOffchainMessageOptions,
  'version'
> & {version: 2};

/** Output of signing an offchain message: the full signed bytes and the signature over them. */
export type SignOffchainMessageOutput = Omit<
  SolanaSignOffchainMessageOutput,
  'signature'
> & {readonly signature: SignatureBytes};

/** Output of signing a version 2 offchain message. */
export interface SignOffchainMessageV2Output {
  readonly signedOffchainMessage: ReadonlyUint8Array;
  /** 64 bytes for Ed25519, 2,420 bytes for ML-DSA-44. */
  readonly signature: ReadonlyUint8Array;
  readonly signatureType: SolanaSignatureScheme;
}

/** A sign-in over a version 2 offchain message, which takes a wallet with `solana:signIn` `2.0.0`. */
export type SignInV2Input = Omit<SolanaSignInInput, 'useOffchainMessage'> & {
  readonly useOffchainMessage: {readonly messageVersion: 2};
};

/** Output of signing in over a version 2 offchain message. */
export type SignInV2Output = Omit<
  SolanaSignInOutput,
  'signatureType' | 'signedMessageFormat'
> & {
  readonly signatureType: SolanaSignatureScheme;
  readonly signedMessageFormat: {
    readonly kind: 'offchainMessage';
    readonly messageVersion: 2;
  };
};

export interface SendTransactionOptions extends SendOptions {
  /** Additional local signers applied before the wallet signs. A v2 transaction takes none: apply them with its `partialSign`. */
  signers?: Signer[];
}

/** Discovered wallets are always installed; the other states exist for v1 source compatibility. */
export enum WalletReadyState {
  Installed = 'Installed',
  NotDetected = 'NotDetected',
  Loadable = 'Loadable',
  Unsupported = 'Unsupported',
}

export enum WalletAdapterNetwork {
  Mainnet = 'mainnet',
  Testnet = 'testnet',
  Devnet = 'devnet',
}

/** The v1 `Wallet` shape used by pickers: identity only, since Wallet Standard wallets share one implementation. */
export interface Wallet {
  readonly adapter: {
    readonly name: string;
    readonly icon: UiWallet['icon'];
    /** Always empty: Wallet Standard defines no download URL. */
    readonly url: string;
    readonly readyState: WalletReadyState;
  };
  readonly readyState: WalletReadyState;
}

/** Operations shared by neutral consumers and React hooks. */
export interface WalletOperations {
  select(name: string | null): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** Resolves to the transaction's signature, or to the ID of a v2 transaction as 64 lowercase hex characters. */
  sendTransaction(
    transaction: WalletTransaction,
    connection: Connection,
    options?: SendTransactionOptions,
  ): Promise<TransactionSignature>;
  signTransaction?: <T extends WalletTransaction>(transaction: T) => Promise<T>;
  signAllTransactions?: <T extends WalletTransaction>(
    transactions: T[],
  ) => Promise<T[]>;
  signMessage?: (message: Uint8Array) => Promise<SignatureBytes>;
  signOffchainMessage?: {
    (
      message: string,
      options: SignOffchainMessageV2Options,
    ): Promise<SignOffchainMessageV2Output>;
    (
      message: string,
      options?: SignOffchainMessageOptions,
    ): Promise<SignOffchainMessageOutput>;
  };
  signIn?: {
    (input: SignInV2Input): Promise<SignInV2Output>;
    (input?: SolanaSignInInput): Promise<SolanaSignInOutput>;
  };
}

/** Immutable view of the wallet client, as returned by `useWallet()` and `controller.getSnapshot()`. */
export interface WalletContextState extends WalletOperations {
  readonly wallets: readonly Wallet[];
  readonly selectedWallet: Wallet | null;
  readonly wallet: Wallet | null;
  readonly publicKey: PublicKey | null;
  readonly account: UiWalletAccount | null;
  readonly address: UiWalletAccount['address'] | null;
  readonly signer: WalletSigner | null;
  /** The signature scheme and keys of a connected account that lists `solana:typedSigner`; `null` for any other account, or when the wallet's description doesn't match the account. */
  readonly typedSigner: SolanaTypedSigner | null;
  readonly supportedTransactionVersions: SupportedTransactionVersions | null;
  readonly supportsSignInWithOffchainMessage: boolean;
  /** Whether the selected wallet signs in over a version 2 offchain message, which an ML-DSA-44 account requires. */
  readonly supportsSignInWithOffchainMessageVersion2: boolean;
  readonly connected: boolean;
  readonly connecting: boolean;
  readonly disconnecting: boolean;
  readonly autoConnect: boolean;
  readonly status: WalletStatus;
}
