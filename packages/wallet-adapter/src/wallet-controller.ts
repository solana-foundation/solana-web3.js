import {
  bytesEqual,
  createClient,
  getAddressDecoder,
  getBase58Decoder,
  isSolanaError,
  isTransactionPartialSigner,
  signatureBytes,
  SOLANA_ERROR__WALLET__NOT_CONNECTED,
  type Address,
  type SignatureBytes,
} from '@solana/kit';
import {
  supportsSignInWithOffchainMessage,
  walletSigner,
  type WalletPluginConfig,
} from '@solana/kit-plugin-wallet';
import type {
  SolanaSignAndSendTransactionFeature,
  SolanaSignInInput,
  SolanaSignOffchainMessageFeature,
  SolanaSignTransactionFeature,
} from '@solana/wallet-standard-features';
import {PublicKey, type Connection} from '@solana/web3.js';
import {getWalletAccountFeature} from '@wallet-standard/ui';
import {getWalletAccountForUiWalletAccount} from '@wallet-standard/ui-registry';

import {
  WalletConfigError,
  WalletError,
  WalletConnectionError,
  WalletDisconnectionError,
  WalletNotConnectedError,
  WalletNotReadyError,
  WalletNotSelectedError,
  WalletSendTransactionError,
  WalletSignInError,
  WalletSignMessageError,
  WalletSignOffchainMessageError,
  WalletSignTransactionError,
} from './errors.js';
import {
  assertCallerSignaturesPreserved,
  callerAuthorization,
  isTransactionV2,
  isVersionedTransaction,
  serializeTransaction,
  signTransactionsWithKit,
  transactionIdFromOutput,
} from './transactions.js';
import {
  SolanaTypedSigner,
  type SolanaTypedSignerFeature,
} from './typed-signer.js';
import {
  WalletReadyState,
  type SendTransactionOptions,
  type SignOffchainMessageOptions,
  type SignOffchainMessageOutput,
  type UiWallet,
  type UiWalletAccount,
  type Wallet,
  type WalletContextState,
  type WalletOperations,
  type WalletTransaction,
} from './types.js';

/**
 * Hostnames of the public RPC endpoints Solana operates for each cluster. Only these hosts state
 * their cluster reliably enough to reject a transaction over; every other hostname (self-hosted
 * nodes, third-party providers, proxies, tunnels, local validators) can serve any cluster
 * regardless of what its name suggests, so no cluster is inferred from it.
 *
 * @see https://solana.com/docs/references/clusters
 */
const OFFICIAL_ENDPOINT_CHAINS: Record<string, WalletPluginConfig['chain']> = {
  'api.devnet.solana.com': 'solana:devnet',
  'api.mainnet-beta.solana.com': 'solana:mainnet',
  'api.mainnet.solana.com': 'solana:mainnet',
  'api.testnet.solana.com': 'solana:testnet',
};

/** The cluster an RPC endpoint URL identifies, or `undefined` when the host does not state one. */
function chainForEndpoint(
  endpoint: string,
): WalletPluginConfig['chain'] | undefined {
  try {
    return OFFICIAL_ENDPOINT_CHAINS[new URL(endpoint).hostname];
  } catch {
    return undefined;
  }
}

/** Refuse to submit through an endpoint that plainly names a different cluster than the wallet chain. */
function assertEndpointMatchesChain(
  connection: Connection,
  chain: WalletPluginConfig['chain'],
) {
  const endpoint = connection?.rpcEndpoint;
  if (typeof endpoint !== 'string') return;
  const inferred = chainForEndpoint(endpoint);
  if (inferred !== undefined && inferred !== chain) {
    throw new WalletConfigError(
      `The connection endpoint ${endpoint} targets ${inferred} but the wallet is configured for ${chain}.`,
    );
  }
}

export interface WalletController extends Pick<
  WalletOperations,
  'select' | 'connect' | 'disconnect' | 'sendTransaction'
> {
  getSnapshot(): WalletContextState;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

export interface WalletControllerOptions extends WalletPluginConfig {
  onError?: (error: WalletError, adapter?: Wallet['adapter']) => void;
}

const addressDecoder = getAddressDecoder();
const base58 = getBase58Decoder();

/** v1 passed its own errors through unchanged and wrapped everything else. */
function wrap<T extends WalletError>(
  error: unknown,
  Wrapper: new (message: string, cause: unknown) => T,
  message: string,
): WalletError {
  if (error instanceof WalletError) return error;
  // Kit reports a wallet that vanished or came back without accounts as not connected; v1 apps test that class.
  const Wallet = isSolanaError(error, SOLANA_ERROR__WALLET__NOT_CONNECTED)
    ? WalletNotConnectedError
    : Wrapper;
  return new Wallet(
    error instanceof Error && error.message ? error.message : message,
    error,
  );
}

/** Kit rejects a request superseded by a newer connect or sign-in; nothing failed. */
function superseded(error: unknown): boolean {
  // Kit's only signal is this DOMException; a wallet's own AbortError is a failure and is reported.
  return (
    error instanceof DOMException &&
    error.name === 'AbortError' &&
    error.message.includes('superseded')
  );
}

/** v1 refused transaction versions the wallet does not advertise instead of letting the wallet fail. */
function assertSupportedVersions(
  account: UiWalletAccount,
  featureName: 'solana:signTransaction' | 'solana:signAndSendTransaction',
  transactions: readonly WalletTransaction[],
) {
  const feature = getWalletAccountFeature(account, featureName) as
    | SolanaSignTransactionFeature['solana:signTransaction']
    | SolanaSignAndSendTransactionFeature['solana:signAndSendTransaction'];
  for (const transaction of transactions) {
    const version = 'version' in transaction ? transaction.version : 'legacy';
    if (
      !feature.supportedTransactionVersions.some(
        supported => supported === version,
      )
    ) {
      throw new Error(
        `The wallet does not support transaction version ${version}.`,
      );
    }
  }
}

/**
 * A frozen copy of the wallet's description of a typed signer account, or `null` when the account
 * isn't one or the description doesn't match it. The bump isn't checked against the address:
 * validators do that when they verify a typed signature.
 */
function readTypedSigner(account: UiWalletAccount): SolanaTypedSigner | null {
  if (!account.features.includes(SolanaTypedSigner)) return null;
  const {publicKey} = account;
  try {
    const feature = getWalletAccountFeature(
      account,
      SolanaTypedSigner,
    ) as SolanaTypedSignerFeature['solana:typedSigner'];
    const described = feature.getTypedSigner(account.address);
    if (!described) return null;
    const {address, signatureScheme} = described;
    if (
      address !== account.address ||
      !bytesEqual(publicKey, described.publicKey)
    )
      return null;
    if (signatureScheme === 'ed25519') {
      return publicKey.length === 32 &&
        addressDecoder.decode(publicKey) === address
        ? Object.freeze({address, publicKey, signatureScheme})
        : null;
    }
    const {bump} = described;
    return signatureScheme === 'ml-dsa-44' &&
      publicKey.length === 1312 &&
      Number.isInteger(bump) &&
      bump >= 0 &&
      bump <= 255
      ? Object.freeze({address, bump, publicKey, signatureScheme})
      : null;
  } catch {
    return null;
  }
}

/** The familiar wallet-adapter operations over Kit's wallet plugin: one client, one connection, one signer. */
export function createWalletController({
  onError,
  ...config
}: WalletControllerOptions): WalletController {
  const client = createClient().use(walletSigner(config));
  const namespace = client.wallet;
  // `undefined` follows the active (or restored) connection; `null` is an explicit deselection, as in v1.
  let selectedName: string | null | undefined;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const views = new WeakMap<UiWallet, Wallet>();
  function view(ui: UiWallet): Wallet {
    let wallet = views.get(ui);
    if (!wallet) {
      wallet = Object.freeze({
        adapter: Object.freeze({
          icon: ui.icon,
          name: ui.name,
          readyState: WalletReadyState.Installed,
          url: '',
        }),
        readyState: WalletReadyState.Installed,
      });
      views.set(ui, wallet);
    }
    return wallet;
  }
  function report<T extends WalletError>(error: T, wallet?: UiWallet): T {
    try {
      onError?.(error, wallet && view(wallet).adapter);
    } catch {
      /* A throwing handler must not replace the wallet's failure. */
    }
    return error;
  }
  const unsubscribe = namespace.subscribe(notify);
  const active = () => namespace.getState().connected;
  /** The wallet a selection currently resolves to; unknown names resolve to nothing. */
  function resolve(name = selectedName): UiWallet | undefined {
    const state = namespace.getState();
    if (name === undefined) {
      const account = state.connected?.account ?? state.reconnectingTo;
      return account
        ? state.wallets.find(wallet => wallet.accounts.includes(account))
        : undefined;
    }
    return state.wallets.find(wallet => wallet.name === name);
  }
  /** Wallets are selected by name, so a name registered more than once is listed once: the first registration wins. */
  function uniqueByName(wallets: readonly UiWallet[]): UiWallet[] {
    const seen = new Set<string>();
    return wallets.filter(
      wallet => !seen.has(wallet.name) && Boolean(seen.add(wallet.name)),
    );
  }
  function select(name: string | null): void {
    if (selectedName === name) return;
    selectedName = name;
    notify();
  }
  function selectedWallet(): UiWallet {
    const wallet = resolve();
    if (wallet) return wallet;
    if (selectedName)
      throw new WalletNotReadyError(`Wallet '${selectedName}' is unavailable.`);
    throw new WalletNotSelectedError('Select a wallet before connecting.');
  }
  async function connect(): Promise<void> {
    let target: UiWallet | undefined;
    try {
      if (selectedName === undefined && !active()) {
        // v1 let an automatic reconnect finish instead of prompting again.
        await namespace.whenReady();
        if (active()) return;
      }
      target = selectedWallet();
      if (active()?.wallet.name === target.name) return;
      await namespace.connect(target);
    } catch (error) {
      if (superseded(error)) throw error;
      throw report(
        wrap(error, WalletConnectionError, 'Wallet connection failed.'),
        target,
      );
    }
  }
  async function disconnect(): Promise<void> {
    const target = active()?.wallet;
    select(null);
    try {
      await namespace.disconnect();
    } catch (error) {
      throw report(
        wrap(error, WalletDisconnectionError, 'Wallet disconnection failed.'),
        target,
      );
    }
  }
  async function signIn(input?: SolanaSignInInput) {
    let target: UiWallet | undefined;
    try {
      target = selectedWallet();
      return await namespace.signIn(target, input ?? {});
    } catch (error) {
      if (superseded(error)) throw error;
      throw report(
        wrap(error, WalletSignInError, 'Wallet sign-in failed.'),
        target,
      );
    }
  }
  const modifyingSigner = () => {
    const signer = active()?.signer;
    return signer && 'modifyAndSignTransactions' in signer ? signer : undefined;
  };
  const canSignMessages = () =>
    active()?.account.features.includes('solana:signMessage') ?? false;
  async function signMessage(message: Uint8Array): Promise<SignatureBytes> {
    const connected = active();
    try {
      if (!connected || !canSignMessages()) {
        throw new WalletNotReadyError(
          'The connected wallet cannot sign messages.',
        );
      }
      return signatureBytes(await namespace.signMessage(message));
    } catch (error) {
      throw report(
        wrap(error, WalletSignMessageError, 'Wallet message signing failed.'),
        connected?.wallet,
      );
    }
  }
  const canSignOffchainMessages = () =>
    active()?.account.features.includes('solana:signOffchainMessage') ?? false;
  async function signOffchainMessage(
    message: string,
    options: SignOffchainMessageOptions = {},
  ): Promise<SignOffchainMessageOutput> {
    const connected = active();
    try {
      if (!connected || !canSignOffchainMessages()) {
        throw new WalletNotReadyError(
          'The connected wallet cannot sign offchain messages.',
        );
      }
      const feature = getWalletAccountFeature(
        connected.account,
        'solana:signOffchainMessage',
      ) as SolanaSignOffchainMessageFeature['solana:signOffchainMessage'];
      if (!feature.supportedMessageVersions.includes(1)) {
        throw new WalletNotReadyError(
          'The wallet does not support version 1 offchain messages.',
        );
      }
      const requiredSigners = options.requiredSigners?.map(publicKey => {
        if (publicKey.length !== 32) {
          throw new RangeError('Required signer public keys must be 32 bytes.');
        }
        return addressDecoder.decode(publicKey);
      });
      const address = connected.account.address as Address;
      const {content, signatures} = await namespace.signOffchainMessage({
        message,
        requiredSigners,
        version: 1,
      });
      return {signature: signatures[address]!, signedOffchainMessage: content};
    } catch (error) {
      throw report(
        wrap(
          error,
          WalletSignOffchainMessageError,
          'Wallet offchain message signing failed.',
        ),
        connected?.wallet,
      );
    }
  }
  function assertTypedSignerMatches(account: UiWalletAccount) {
    if (
      account.features.includes(SolanaTypedSigner) &&
      !getSnapshot().typedSigner
    ) {
      throw new WalletNotReadyError(
        "The wallet's typed signer does not match the connected account.",
      );
    }
  }
  async function signAllTransactions<T extends WalletTransaction>(
    transactions: T[],
  ): Promise<T[]> {
    const connected = active();
    try {
      const signer = modifyingSigner();
      if (!connected || !signer) {
        throw new WalletNotReadyError(
          'The connected wallet cannot return signed transactions.',
        );
      }
      assertTypedSignerMatches(connected.account);
      assertSupportedVersions(
        connected.account,
        'solana:signTransaction',
        transactions,
      );
      return await signTransactionsWithKit(
        batch => signer.modifyAndSignTransactions(batch),
        transactions,
      );
    } catch (error) {
      throw report(
        wrap(
          error,
          WalletSignTransactionError,
          'Wallet transaction signing failed.',
        ),
        connected?.wallet,
      );
    }
  }
  async function signTransaction<T extends WalletTransaction>(
    transaction: T,
  ): Promise<T> {
    return (await signAllTransactions([transaction]))[0]!;
  }
  async function sendTransaction(
    transaction: WalletTransaction,
    connection: Connection,
    options: SendTransactionOptions = {},
  ) {
    const connected = active();
    try {
      if (!connected)
        throw new WalletNotConnectedError('Wallet not connected.');
      assertEndpointMatchesChain(connection, config.chain);
      const signer = connected.signer;
      if (!signer)
        throw new WalletNotReadyError(
          'The connected wallet account cannot sign transactions.',
        );
      assertTypedSignerMatches(connected.account);
      const sending = 'signAndSendTransactions' in signer;
      assertSupportedVersions(
        connected.account,
        sending ? 'solana:signAndSendTransaction' : 'solana:signTransaction',
        [transaction],
      );
      const {signers, ...sendOptions} = options;
      const {maxRetries, minContextSlot, ...standardOptions} = sendOptions;
      if (sending) {
        // Options the wallet cannot accept are refused before the caller's transaction is completed or signed.
        for (const value of [maxRetries, minContextSlot]) {
          if (value != null && !Number.isSafeInteger(Number(value))) {
            throw new RangeError(
              'Wallet Standard send options must be safe integers.',
            );
          }
        }
      }
      if (!('version' in transaction)) {
        // v1 completed legacy transactions before signing.
        transaction.feePayer ??= new PublicKey(connected.account.address);
        if (!transaction.recentBlockhash && !transaction.nonceInfo) {
          const {blockhash, lastValidBlockHeight} =
            await connection.getLatestBlockhash({
              commitment: sendOptions.preflightCommitment,
              minContextSlot: sendOptions.minContextSlot,
            });
          // The caller can finish the lifetime while the RPC request is pending.
          if (!transaction.recentBlockhash && !transaction.nonceInfo) {
            transaction.recentBlockhash = blockhash;
            transaction.lastValidBlockHeight = lastValidBlockHeight;
          }
        }
      }
      if (signers?.length) {
        if (isTransactionV2(transaction)) {
          throw new Error(
            'The `signers` option does not support v2 transactions. Sign with `transaction.partialSign` before sending.',
          );
        }
        if (isVersionedTransaction(transaction)) {
          const transactionSigners = signers.filter(isTransactionPartialSigner);
          if (transactionSigners.length !== signers.length) {
            throw new Error(
              'Every additional signer for a versioned transaction must implement signTransactions.',
            );
          }
          await transaction.sign(transactionSigners);
        } else {
          await transaction.partialSign(...signers);
        }
      }
      if (sending) {
        // Kit's sending signer forwards only minContextSlot; v1 forwarded every send option, so call the feature.
        const feature = getWalletAccountFeature(
          connected.account,
          'solana:signAndSendTransaction',
        ) as SolanaSignAndSendTransactionFeature['solana:signAndSendTransaction'];
        const [result] = await feature.signAndSendTransaction({
          account: getWalletAccountForUiWalletAccount(connected.account),
          chain: config.chain,
          options: {
            ...standardOptions,
            ...(maxRetries === undefined
              ? {}
              : {maxRetries: Number(maxRetries)}),
            ...(minContextSlot === undefined
              ? {}
              : {minContextSlot: Number(minContextSlot)}),
          },
          transaction: await serializeTransaction(transaction),
        });
        if (!result)
          throw new Error('The wallet returned no submission signature.');
        return isTransactionV2(transaction)
          ? transactionIdFromOutput(result.signature)
          : base58.decode(signatureBytes(result.signature));
      }
      if (!('modifyAndSignTransactions' in signer)) {
        throw new WalletNotReadyError(
          'The connected wallet cannot return signed transactions.',
        );
      }
      const authorization = callerAuthorization(
        transaction,
        connected.account.address,
      );
      const [signed] = await signTransactionsWithKit(
        batch => signer.modifyAndSignTransactions(batch),
        [transaction],
      );
      assertCallerSignaturesPreserved(authorization, signed!);
      // The RPC verifies signatures; only their presence is checked here.
      const bytes =
        'version' in signed!
          ? signed.serialize()
          : await signed!.serialize({verifySignatures: false});
      return await connection.sendRawTransaction(bytes, sendOptions);
    } catch (error) {
      throw report(
        wrap(
          error,
          WalletSendTransactionError,
          'Wallet transaction submission failed.',
        ),
        connected?.wallet,
      );
    }
  }
  let state = namespace.getState();
  let snapshot: WalletContextState | undefined;
  let snapshotSelection: string | null | undefined;
  function getSnapshot(): WalletContextState {
    const next = namespace.getState();
    if (!snapshot || state !== next || snapshotSelection !== selectedName) {
      const connected = next.connected;
      const selected = resolve();
      const publicKey =
        connected === null
          ? null
          : snapshot?.publicKey?.toBase58() === connected.account.address
            ? snapshot.publicKey
            : new PublicKey(connected.account.address);
      const typedSigner =
        connected === null
          ? null
          : snapshot?.account === connected.account
            ? snapshot.typedSigner
            : readTypedSigner(connected.account);
      snapshot = Object.freeze({
        account: connected?.account ?? null,
        address: connected?.account.address ?? null,
        autoConnect: config.autoConnect ?? true,
        connect,
        connected: connected !== null,
        connecting:
          next.status === 'connecting' || next.status === 'reconnecting',
        disconnect,
        disconnecting: next.status === 'disconnecting',
        publicKey,
        select,
        selectedWallet: selected ? view(selected) : null,
        sendTransaction,
        signAllTransactions: modifyingSigner() && signAllTransactions,
        signIn: selected?.features.includes('solana:signIn')
          ? signIn
          : undefined,
        signMessage: canSignMessages() ? signMessage : undefined,
        signOffchainMessage: canSignOffchainMessages()
          ? signOffchainMessage
          : undefined,
        signTransaction: modifyingSigner() && signTransaction,
        signer: connected?.signer ?? null,
        status: next.status,
        supportedTransactionVersions:
          connected?.supportedTransactionVersions ?? null,
        supportsSignInWithOffchainMessage: selected
          ? supportsSignInWithOffchainMessage(selected)
          : false,
        typedSigner,
        wallet: connected
          ? view(connected.wallet)
          : selected
            ? view(selected)
            : null,
        wallets:
          snapshot && state.wallets === next.wallets
            ? snapshot.wallets
            : Object.freeze(uniqueByName(next.wallets).map(view)),
      });
      state = next;
      snapshotSelection = selectedName;
    }
    return snapshot;
  }
  return {
    connect,
    disconnect,
    dispose() {
      unsubscribe();
      listeners.clear();
      client[Symbol.dispose]();
    },
    getSnapshot,
    select,
    sendTransaction,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
