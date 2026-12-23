# `@solana/wallet-adapter`

Wallet-adapter hooks and UI for [`@solana/web3.js`](https://github.com/solana-foundation/solana-web3.js) v3 applications.

The familiar v1 providers, hooks, components and error classes, implemented on [`@solana/kit-plugin-wallet`](https://github.com/anza-xyz/kit-plugins). Wallets are discovered through Wallet Standard registration in the browser; there are no per-wallet adapter constructors. Coming from `@solana/wallet-adapter-react`? See the [release notes](./RELEASE_NOTES.md) for the migration guide.

> Looking for Legacy `@solana/wallet-adapter-react` (0.x)? That code exists in the [`anza-xyz/wallet-adapter`](https://github.com/anza-xyz/wallet-adapter) repo.

## Installation

```shell
npm install @solana/wallet-adapter @solana/web3.js @solana/kit
```

The package is ESM and requires Node `^22.22.2 || ^24.15.0 || >=26.0.0`. The React entries need React and React DOM ^19.3.1, the range supported by Kit's wallet plugin.

## Quick start

```tsx
import '@solana/wallet-adapter/styles.css';
import {
  ConnectionProvider,
  WalletModalProvider,
  WalletMultiButton,
  WalletProvider,
  useWallet,
} from '@solana/wallet-adapter';
import {clusterApiUrl} from '@solana/web3.js';

function App() {
  return (
    <ConnectionProvider endpoint={clusterApiUrl('mainnet')}>
      <WalletProvider chain="solana:mainnet">
        <WalletModalProvider>
          <WalletMultiButton />
          <Profile />
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}

function Profile() {
  const {publicKey} = useWallet();
  return <p>{publicKey ? publicKey.toBase58() : 'Not connected'}</p>;
}
```

`WalletProvider` props are Kit's plugin configuration plus `onError`:

| Prop                    | Default                      | Purpose                                                                                                             |
| ----------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `chain`                 | required                     | `solana:mainnet`, `solana:devnet`, `solana:testnet` or `solana:localnet`; selects eligible accounts and features    |
| `autoConnect`           | `true`                       | Reconnect the stored account on mount                                                                               |
| `storage`, `storageKey` | `localStorage`, `kit-wallet` | Where the authorized account is remembered; `storage={null}` disables persistence                                   |
| `filter`                | all wallets                  | Predicate over discovered Wallet Standard wallets                                                                   |
| `onError`               | none                         | Called with each operation failure and, when known, the `adapter` (`name`, `icon`) of the wallet involved, as in v1 |

Keep object and function props referentially stable; changing `chain`, `filter` or the storage options recreates the client.

## Entries

| Import                              | Contents                                                                                 |
| ----------------------------------- | ---------------------------------------------------------------------------------------- |
| `@solana/wallet-adapter`            | Providers, hooks, UI components and everything in `/core`                                |
| `@solana/wallet-adapter/core`       | Framework-neutral `createWalletController`, types and errors; no React                   |
| `@solana/wallet-adapter/ui`         | `WalletMultiButton`, `WalletModal`, connect/disconnect buttons and headless button hooks |
| `@solana/wallet-adapter/styles.css` | The default stylesheet                                                                   |

### Hooks

| Hook                                                                                | Returns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `useWallet()`                                                                       | The wallet snapshot: `wallets`, `wallet`, `selectedWallet`, `publicKey`, `account`, `signer`, `typedSigner`, `supportedTransactionVersions`, `supportsSignInWithOffchainMessage`, `supportsSignInWithOffchainMessageVersion2`, `connected`, `connecting`, `disconnecting`, `status`, `autoConnect` and the operations `select`, `connect`, `disconnect`, `sendTransaction`, and when the wallet supports them, `signTransaction`, `signAllTransactions`, `signMessage`, `signIn`, `signOffchainMessage` |
| `useConnection()`                                                                   | `{ connection }` from the nearest `ConnectionProvider`; throws `WalletConfigError` without one                                                                                                                                                                                                                                                                                                                                                                                                          |
| `useAnchorWallet()`                                                                 | `{ publicKey, signTransaction, signAllTransactions }` when the wallet can sign, else `undefined`. Deprecated until an Anchor release targets web3.js v3                                                                                                                                                                                                                                                                                                                                                 |
| `useLocalStorage(key, defaultState)`                                                | JSON-persisted React state; setting `null` removes the key                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `useWalletModal()`                                                                  | `{ visible, setVisible }` from `WalletModalProvider`                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `useWalletConnectButton()`, `useWalletDisconnectButton()`, `useWalletMultiButton()` | Headless state for custom controls                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

`select`, `connect`, `disconnect` and `sendTransaction` keep one identity for the provider's lifetime, so effects may depend on them. Children render on the server in the disconnected state; discovery and reconnect start after hydration.

### Without React

```ts
import {createWalletController} from '@solana/wallet-adapter/core';

const controller = createWalletController({chain: 'solana:mainnet'});
const unsubscribe = controller.subscribe(() =>
  render(controller.getSnapshot()),
);
controller.select('Phantom');
await controller.connect();
// ...
unsubscribe();
controller.dispose();
```

The controller exposes the same snapshot and operations the hooks do.

## Signing and sending

`sendTransaction(transaction, connection, options?)` accepts a legacy `Transaction` or a `VersionedTransaction`. A legacy transaction without a fee payer or blockhash is completed from the connected account and `connection.getLatestBlockhash()` first, as in v1. `options.signers` are applied before the wallet signs. Wallets that implement `solana:signAndSendTransaction` broadcast themselves and receive `skipPreflight`, `preflightCommitment`, `maxRetries` and `minContextSlot`, as in v1; otherwise the wallet signs and the transaction is sent through the connection with the same options.

`signTransaction` and `signAllTransactions` return new transaction objects of the same class. Client-side lifetime bookkeeping (`lastValidBlockHeight`, `nonceInfo`) is carried over while the wallet leaves the lifetime unchanged.

`signMessage(message)` and `signOffchainMessage(message, { requiredSigners? })` return Kit `SignatureBytes`, so the results verify with `publicKey.verifySignature(signature, message)` or Kit's `verifySignature` without a cast. `signOffchainMessage` signs a version 1 [off-chain message](https://github.com/anza-xyz/wallet-standard/blob/master/packages/solana/features/src/signOffchainMessage.ts) when the wallet advertises `solana:signOffchainMessage`; `requiredSigners` defaults to the connected account's public key and must include it. With `version: 2` it signs a version 2 message and returns a different shape, [described below](#offchain-messages-and-sign-in). The call rejects unless the wallet signed exactly the requested message and its signature verifies against the connected account.

`signIn(input?)` hands the Wallet Standard `SolanaSignInInput` to the selected wallet and returns its output. `verifySignIn(input, output, typedSigner?)` checks that output: it resolves `true` when the signed message reproduces the input, names the connected account, and carries that account's valid signature. When the input has `useOffchainMessage`, only an off-chain message of the version it asks for verifies; without it, the plain text or a version 1 off-chain message does, and a version 2 message doesn't. Pass `useOffchainMessage: { messageVersion: 1 }` to have the wallet wrap the Sign In With Solana text in a version 1 off-chain message, which is what hardware wallets can display and sign; `output.signedMessageFormat` then reports `{ kind: 'offchainMessage', messageVersion: 1 }`. Wallets advertising `solana:signIn` version `1.1.0` or a later `1.x` accept this option, and wallets advertising [`2.x`](#offchain-messages-and-sign-in) require it; `supportsSignInWithOffchainMessage` reports whether the selected wallet is either, and the call rejects with `WalletSignInError` before reaching a wallet that is neither. From a `1.x` wallet, an off-chain message must be the canonical encoding of a version 1 off-chain message whose only required signer is the signed-in account, with that account's valid signature, or the call rejects with `WalletSignInError`; `verifySignIn` still checks the text inside it against the input. `verifySignIn` tells the two kinds apart by `output.signedMessageFormat`, so keep that field when sending the output to a server.

The rest of a sign-in is up to your application. Set `domain` and `nonce` in the input: if you leave out `domain`, any domain that the wallet states verifies. Check `issuedAt`, `expirationTime` and `notBefore` against the current time, and accept each `nonce` only once. To verify on a server, give it the original input along with the output, and have it check that the input is one it expects rather than trust the client's.

`useWallet().signer` is the active account's Kit signer for applications that also build Kit transactions.

`useWallet().supportedTransactionVersions` is the set of transaction versions the connected account accepts on every signing path it exposes, or `null` while disconnected. Wallets that predate versioned transactions report `Set(['legacy'])`; an account that cannot sign transactions reports an empty set. Check membership for the version you intend to send rather than assuming a ceiling, since the set grows as Wallet Standard adds versions:

```ts
const {supportedTransactionVersions} = useWallet();
const canSendV1 = supportedTransactionVersions?.has(1) ?? false;
```

`sendTransaction`, `signTransaction` and `signAllTransactions` reject with `WalletSignTransactionError` or `WalletSendTransactionError` before calling the wallet when a transaction's version is not supported on the path that will be used.

## v2 transactions and typed signers

> Experimental. v2 transactions ([SIMD-0759](https://github.com/solana-foundation/solana-improvement-documents/pull/759)) and the Wallet Standard [draft](https://github.com/amilz/wallet-standard/pull/1) this support follows may both change.

A v2 transaction can be signed by ML-DSA-44 accounts, a post-quantum signature scheme, as well as Ed25519 ones. `sendTransaction`, `signTransaction` and `signAllTransactions` accept one next to the other transaction classes. Signing one needs a `@solana/kit` that supports v2 transactions: the `experimental` snapshot that the peer range names and this workspace pins. The peer range also allows stable `^8.6.0`, whose transaction codec rejects version 2, so signing fails there. Build the transaction with the `TransactionV2` that the experimental build of `@solana/web3.js` exports:

```ts
const {publicKey, sendTransaction, supportedTransactionVersions} = useWallet();

if (publicKey && supportedTransactionVersions?.has(2)) {
  const {blockhash} = await connection.getLatestBlockhash();
  const transaction = new TransactionV2({
    feePayer: publicKey,
    recentBlockhash: blockhash,
  })
    .add(instruction)
    .setComputeUnitLimit(10_000)
    .setLoadedAccountsDataSizeLimit(1_000_000);
  const transactionId = await sendTransaction(transaction, connection);
}
```

- `sendTransaction` resolves to the transaction ID, 64 lowercase hex characters, which `connection.confirmTransaction` accepts. The ID equals `transaction.id` unless the wallet changed the transaction. `sendTransaction` doesn't fill in the fee payer or blockhash.
- `sendTransaction` rejects `options.signers`. Apply other signatures with `transaction.partialSign` first; when the wallet only signs, the call rejects unless they come back unchanged, as for other transactions.
- `signTransaction` and `signAllTransactions` return new `TransactionV2`s with the size limit of the input, but Kit's wallet signer refuses a signed v2 transaction larger than 8,192 bytes whatever that limit is. The wallet's ML-DSA-44 signature adds 3,669 bytes to the serialized size of the unsigned transaction.
- `isVersionedTransaction` is `false` for a v2 transaction.

`publicKey` and `address` are always the account address. For an ML-DSA-44 account that is its signer address, which is derived from the 1,312-byte ML-DSA public key in `account.publicKey`. `typedSigner` describes how the account signs:

```ts
const {typedSigner} = useWallet();
// {signatureScheme: 'ed25519', address, publicKey}
// {signatureScheme: 'ml-dsa-44', address, publicKey, bump}
```

It is `null` while disconnected, for an account that doesn't list the `solana:typedSigner` feature, and when the wallet's description of a connected account doesn't match it. In that last case the three transaction operations and `signOffchainMessage` reject with `WalletNotReadyError`, and signing in to such an account through a `2.x` wallet rejects with `WalletSignInError`. `signMessage`, `signer` and signing in through a `1.x` wallet are not blocked, although the draft forbids using such an account. An ML-DSA-44 account whose description is missing or has another address, public key or scheme never connects at all; one whose `bump` is invalid connects with a `null` `typedSigner`.

### Offchain messages and sign-in

An ML-DSA-44 account signs messages with version 2 offchain messages, which Ed25519 accounts can sign too. Ask for one with `version: 2`:

```ts
const {signOffchainMessage} = useWallet();

if (signOffchainMessage) {
  const output = await signOffchainMessage('Hello', {version: 2});
  // {signedOffchainMessage, signature, signatureType}
}
```

- `signature` is 64 bytes for `'ed25519'` and 2,420 bytes for `'ml-dsa-44'`, so it isn't a Kit `SignatureBytes`, and `publicKey.verifySignature` doesn't verify an ML-DSA-44 one.
- `requiredSigners` are 32-byte addresses, such as `publicKey.toBytes()`, and default to the connected account's.
- `version` has to be the literal `1` or `2`, which selects the result type, and the call rejects any other value. Without it the message is version 1, and for an ML-DSA-44 account the call rejects before the wallet is asked.
- The call rejects with `WalletSignOffchainMessageError` unless the wallet signed a version 2 message with exactly the requested text and signers, `signatureType` is the scheme of the connected account, and the signature verifies for that account.

To verify an output elsewhere, use `verifySignOffchainMessage(input, output, typedSigner?)`. It checks one signature, so verify one output per required signer:

```ts
import {verifySignOffchainMessage} from '@solana/wallet-adapter';

// `output` is what `signOffchainMessage` resolved to.
const {account, publicKey, typedSigner} = useWallet();

const valid = await verifySignOffchainMessage(
  {
    account: account!,
    message: 'Hello',
    messageVersion: 2,
    requiredSigners: [publicKey!.toBytes()],
  },
  output,
  typedSigner ?? undefined,
);
```

A wallet with version `2.x` of `solana:signIn` signs in only with an offchain message: the input needs `useOffchainMessage: { messageVersion: 1 }` or `{ messageVersion: 2 }`, and an ML-DSA-44 account needs version 2. Request version 2 when `supportsSignInWithOffchainMessageVersion2` is `true`; requesting it from any other wallet rejects with `WalletSignInError`. The output has a `signatureType` and a `signedMessageFormat`. Pass `verifySignIn` the typed signer of the signed-in account as its third argument when that account lists `solana:typedSigner`. In React, the `typedSigner` that your handler read before calling `signIn` belongs to the earlier state, so verify in a later render, where `useWallet().account` is `output.account` and `typedSigner` describes it; with `createWalletController`, `controller.getSnapshot().typedSigner` describes it as soon as `signIn` resolves. A server needs that typed signer along with the output.

After a `2.x` wallet signs, the adapter verifies the output and then selects the signed-in account, without calling `standard:connect`. As with `1.x` wallets, the wallet must expose that account once it has signed. A failed sign-in leaves the connection and the stored account unchanged, unless the wallet changes its accounts or keys during the call, so that the selected account isn't the verified one: the call then rejects with `WalletSignInError`, and the connection has already changed. `connecting` stays `false` while the sign-in prompt is open.

The package depends on `@noble/post-quantum` to verify ML-DSA-44 signatures.

### Wallet Standard assumptions

- An operation accepts a v2 transaction when `supportedTransactionVersions` of the Wallet Standard feature it uses contains `2`. The version of the feature is not checked.
- An ML-DSA-44 account lists `solana:typedSigner`, and the wallet's feature of that name describes it with `getTypedSigner(address)`. Connecting doesn't check that the public key and bump derive the address. Validators check it when the account signs a transaction, and verifying a version 2 offchain message or sign-in checks it too. Derive the address yourself before relying on it in any other way, such as sending funds to it.
- The wallet receives each missing signature as an Ed25519 typed signature of 64 zero bytes, whatever the scheme of its signer.
- `solana:signAndSendTransaction` returns the 32-byte ID of a v2 transaction followed by 32 bytes of `0xff`. Any other output is rejected.
- `signOffchainMessage` signs a version 2 message when `supportedMessageVersions` of the wallet's feature contains `2`. The version of the feature is not checked.
- Version `2.x` of `solana:signIn` requires `useOffchainMessage`, and its output has `signatureType` and `signedMessageFormat`, also for a version 1 message.
- A version 1 offchain message from a wallet with version `2.x` of `solana:signOffchainMessage` is checked as one from a `1.x` wallet, without its `signatureType`.
- `signMessage`, version 1 offchain messages and plain-text sign-in are for Ed25519 accounts only. For `signMessage` and plain-text sign-in the adapter relies on the wallet not listing `solana:signMessage` for an ML-DSA-44 account, and rejecting plain-text sign-in for one, as the draft requires.

The released `@solana/kit-plugin-wallet` drops every account whose address doesn't encode its public key, so ML-DSA-44 accounts don't connect with it. This workspace [patches](../../patches/@solana__kit-plugin-wallet@0.23.0.patch) it to keep such an account when its address is a valid Solana address that is off the Ed25519 curve, its public key is 1,312 bytes, and `solana:typedSigner` describes it with that address, that public key and the scheme `'ml-dsa-44'`. An application that installs `@solana/wallet-adapter` from npm has to apply the same patch until the plugin supports typed signers. v2 transactions signed by Ed25519 accounts don't need the patch, only a Kit that supports v2.

## Not included

- Wallet adapter constructors, `Base*WalletAdapter` classes and the aggregate `@solana/wallet-adapter-wallets` package. Wallets participate by registering with Wallet Standard.
- Mobile Wallet Adapter setup and WalletConnect. Register the maintained Solana Mobile or Reown Wallet Standard integrations in your application entry; they are then discovered like any other wallet.
- Anchor. Published Anchor (1.x and `anchor-next`) depends on web3.js v1, so `useAnchorWallet()` is exported deprecated: it has the shape Anchor's `Wallet` expects and will be un-deprecated when an Anchor release targets web3.js v3. Until then, adapt at the boundary yourself.
