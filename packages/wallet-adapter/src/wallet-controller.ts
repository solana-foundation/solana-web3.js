import {
  bytesEqual,
  createClient,
  getAddressDecoder,
  getAddressEncoder,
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
  SolanaSignInOutput,
  SolanaSignTransactionFeature,
} from '@solana/wallet-standard-features';
import {PublicKey, type Connection} from '@solana/web3.js';
import {getWalletAccountFeature, getWalletFeature} from '@wallet-standard/ui';
import {
  getOrCreateUiWalletForStandardWallet,
  getWalletAccountForUiWalletAccount,
  getWalletForHandle,
} from '@wallet-standard/ui-registry';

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
  copyBytes,
  verifySignOffchainMessage,
  type SolanaSignOffchainMessageInput,
  type SolanaSignOffchainMessageOutput,
} from './offchain-message.js';
import {verifySignIn} from './sign-in.js';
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
  type SignInV2Input,
  type SignInV2Output,
  type SignOffchainMessageOptions,
  type SignOffchainMessageOutput,
  type SignOffchainMessageV2Options,
  type SignOffchainMessageV2Output,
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

/** The `solana:signOffchainMessage` feature of an account, including version 2 messages. */
type OffchainMessageFeature = {
  readonly supportedMessageVersions: readonly number[];
  signOffchainMessage(
    input: SolanaSignOffchainMessageInput,
  ): Promise<readonly SolanaSignOffchainMessageOutput[]>;
};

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

/** Version 2 of `solana:signIn` signs in only with an offchain message, and is outside Kit's plugin. */
function hasSignInVersion2(wallet: UiWallet): boolean {
  if (!wallet.features.includes('solana:signIn')) return false;
  try {
    const {version} = getWalletFeature(wallet, 'solana:signIn') as {
      version: string;
    };
    return version.startsWith('2.');
  } catch {
    return false;
  }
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
function readTypedSigner(
  account: UiWalletAccount,
  publicKey = account.publicKey,
): SolanaTypedSigner | null {
  if (!account.features.includes(SolanaTypedSigner)) return null;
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
  // Counts the requests that change the connection, so a sign-in can tell that a newer one replaced it.
  let latestRequest = 0;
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
      // The plugin's wallet list can lack the connected account until the wallet emits `change`.
      if (state.connected) return state.connected.wallet;
      const account = state.reconnectingTo;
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
      latestRequest++;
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
    latestRequest++;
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
  async function signInWithVersion2(
    target: UiWallet,
    input: SolanaSignInInput | SignInV2Input | undefined,
  ): Promise<SolanaSignInOutput | SignInV2Output> {
    const messageVersion: number | undefined =
      input?.useOffchainMessage?.messageVersion;
    if (!input || (messageVersion !== 1 && messageVersion !== 2)) {
      throw new Error(
        'This wallet signs in only with an offchain message: set `useOffchainMessage.messageVersion` to 1 or 2.',
      );
    }
    const feature = getWalletFeature(target, 'solana:signIn') as {
      signIn(
        input: SolanaSignInInput | SignInV2Input,
      ): Promise<readonly (SolanaSignInOutput | SignInV2Output)[]>;
    };
    // The wallet gets its own copy, so it can't change what its output is checked against.
    const copyInput = () =>
      ({
        ...input,
        ...(input.resources && {resources: [...input.resources]}),
        useOffchainMessage: {messageVersion},
      }) as SolanaSignInInput | SignInV2Input;
    const expected = copyInput();
    const request = ++latestRequest;
    const assertLatest = () => {
      if (request !== latestRequest) {
        throw new DOMException(
          'Wallet sign-in was superseded by a newer connect, sign-in or disconnect',
          'AbortError',
        );
      }
    };
    const outputs = await feature.signIn(copyInput());
    assertLatest();
    if (outputs.length !== 1) {
      throw new Error('The wallet must return exactly one sign-in output.');
    }
    const {
      account: {address},
      signature,
      signatureType,
      signedMessage,
      signedMessageFormat,
    } = outputs[0]!;
    const mismatch = "The wallet's sign-in output does not match the request.";
    // Version 2 of the feature states the scheme and format of what it signed, version 1 messages included.
    if (
      signatureType === undefined ||
      signedMessageFormat?.kind !== 'offchainMessage' ||
      signedMessageFormat.messageVersion !== messageVersion
    ) {
      throw new Error(mismatch);
    }
    // The wallet may expose the account only once it has signed, so it is read from the wallet.
    const account = getOrCreateUiWalletForStandardWallet(
      getWalletForHandle(target),
    ).accounts.find(candidate => candidate.address === address);
    if (!account) {
      throw new Error('The signed-in account is not available in the wallet.');
    }
    // The wallet can overwrite its key at any time, so every check of the key reads one copy of it.
    const publicKey = copyBytes(account.publicKey);
    if (!publicKey) throw new Error(mismatch);
    const typedSigner = readTypedSigner(account, publicKey) ?? undefined;
    if (!typedSigner && account.features.includes(SolanaTypedSigner)) {
      throw new Error(
        "The wallet's typed signer does not match the signed-in account.",
      );
    }
    // A value that isn't a `Uint8Array` is copied as `null`, which never verifies.
    const output = {
      account: {...account, publicKey},
      signature: copyBytes(signature),
      signatureType,
      signedMessage: copyBytes(signedMessage),
      signedMessageFormat: {
        kind: 'offchainMessage' as const,
        messageVersion,
      },
    } as SolanaSignInOutput | SignInV2Output;
    const verified = await verifySignIn(expected, output, typedSigner);
    assertLatest();
    if (!verified) throw new Error(mismatch);
    namespace.selectAccount(account);
    // Selecting notifies subscribers, during which the wallet can change its accounts. The caller
    // gets the selected account only if it has the address and key that were verified.
    const connected = active()?.account;
    if (
      connected?.address !== address ||
      !bytesEqual(connected.publicKey, publicKey)
    ) {
      throw new Error(mismatch);
    }
    return {...output, account: connected};
  }
  function signIn(input: SignInV2Input): Promise<SignInV2Output>;
  function signIn(input?: SolanaSignInInput): Promise<SolanaSignInOutput>;
  async function signIn(input?: SolanaSignInInput | SignInV2Input) {
    let target: UiWallet | undefined;
    try {
      target = selectedWallet();
      if (hasSignInVersion2(target)) {
        return await signInWithVersion2(target, input);
      }
      if (input?.useOffchainMessage?.messageVersion === 2) {
        throw new Error(
          'This wallet does not sign in with a version 2 offchain message.',
        );
      }
      latestRequest++;
      return await namespace.signIn(target, (input ?? {}) as SolanaSignInInput);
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
  function signOffchainMessage(
    message: string,
    options: SignOffchainMessageV2Options,
  ): Promise<SignOffchainMessageV2Output>;
  function signOffchainMessage(
    message: string,
    options?: SignOffchainMessageOptions,
  ): Promise<SignOffchainMessageOutput>;
  async function signOffchainMessage(
    message: string,
    options: SignOffchainMessageOptions | SignOffchainMessageV2Options = {},
  ): Promise<SignOffchainMessageOutput | SignOffchainMessageV2Output> {
    const connected = active();
    try {
      if (!connected || !canSignOffchainMessages()) {
        throw new WalletNotReadyError(
          'The connected wallet cannot sign offchain messages.',
        );
      }
      const {version = 1} = options;
      if (version !== 1 && version !== 2) {
        throw new RangeError('The offchain message version must be 1 or 2.');
      }
      // Only an Ed25519 account has a 32-byte public key.
      if (version === 1 && connected.account.publicKey.length !== 32) {
        throw new WalletNotReadyError(
          'An ML-DSA-44 account signs only version 2 offchain messages: pass `version: 2`.',
        );
      }
      const feature = getWalletAccountFeature(
        connected.account,
        'solana:signOffchainMessage',
      ) as OffchainMessageFeature;
      if (!feature.supportedMessageVersions.includes(version)) {
        throw new WalletNotReadyError(
          `The wallet does not support version ${version} offchain messages.`,
        );
      }
      assertTypedSignerMatches(connected.account);
      for (const publicKey of options.requiredSigners ?? []) {
        if (publicKey.length !== 32) {
          throw new RangeError('Required signer public keys must be 32 bytes.');
        }
      }
      const address = connected.account.address as Address;
      if (version === 2) {
        return await signOffchainMessageV2(
          feature,
          connected.account,
          message,
          options.requiredSigners ?? [getAddressEncoder().encode(address)],
        );
      }
      const {content, signatures} = await namespace.signOffchainMessage({
        message,
        requiredSigners: options.requiredSigners?.map(publicKey =>
          addressDecoder.decode(publicKey),
        ),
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
  /** Kit's plugin signs version 1 offchain messages only, so this calls the feature. */
  async function signOffchainMessageV2(
    feature: OffchainMessageFeature,
    account: UiWalletAccount,
    message: string,
    signers: NonNullable<SignOffchainMessageOptions['requiredSigners']>,
  ): Promise<SignOffchainMessageV2Output> {
    const typedSigner = getSnapshot().typedSigner ?? undefined;
    const requiredSigners = signers.map(signer => Uint8Array.from(signer));
    const outputs = await feature.signOffchainMessage({
      account: getWalletAccountForUiWalletAccount(account),
      message,
      messageVersion: 2,
      // A copy, so the wallet can't change what its output is checked against.
      requiredSigners: requiredSigners.map(signer => signer.slice()),
    });
    if (outputs.length !== 1) {
      throw new Error(
        'The wallet must return exactly one offchain message output.',
      );
    }
    const {signedOffchainMessage, signature, signatureType} = outputs[0]!;
    // A value that isn't a `Uint8Array` is copied as `null`, which never verifies.
    const output = {
      signature: copyBytes(signature),
      signatureType,
      signedOffchainMessage: copyBytes(signedOffchainMessage),
    } as SolanaSignOffchainMessageOutput;
    const verified = await verifySignOffchainMessage(
      {account, message, messageVersion: 2, requiredSigners},
      output,
      typedSigner,
    );
    if (!verified) {
      throw new Error(
        "The wallet's offchain message output does not match the request.",
      );
    }
    return output as SignOffchainMessageV2Output;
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
          ? supportsSignInWithOffchainMessage(selected) ||
            hasSignInVersion2(selected)
          : false,
        supportsSignInWithOffchainMessageVersion2: selected
          ? hasSignInVersion2(selected)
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
      latestRequest++;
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
