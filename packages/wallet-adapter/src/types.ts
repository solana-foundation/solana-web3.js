import type {SignatureBytes} from '@solana/kit';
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

import type {SolanaTypedSigner} from './typed-signer.js';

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
  /** Required signer public keys, 32 bytes each, including the connected account's; defaults to the connected account's public key. */
  requiredSigners?: SolanaSignOffchainMessageInput['requiredSigners'];
}

/** Output of signing an offchain message: the full signed bytes and the signature over them. */
export type SignOffchainMessageOutput = Omit<
  SolanaSignOffchainMessageOutput,
  'signature'
> & {readonly signature: SignatureBytes};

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
  signOffchainMessage?: (
    message: string,
    options?: SignOffchainMessageOptions,
  ) => Promise<SignOffchainMessageOutput>;
  signIn?: (input?: SolanaSignInInput) => Promise<SolanaSignInOutput>;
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
  readonly connected: boolean;
  readonly connecting: boolean;
  readonly disconnecting: boolean;
  readonly autoConnect: boolean;
  readonly status: WalletStatus;
}
