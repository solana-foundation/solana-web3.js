# `@solana/test-wallet`

A scriptable, headless [Wallet Standard](https://github.com/wallet-standard/wallet-standard) wallet for driving Solana dApps from AI agents ([agent-browser](https://github.com/vercel-labs/agent-browser)) and end-to-end tests. It signs for real with a Kit signer, Ed25519 or [ML-DSA-44](#ml-dsa-44-accounts), so signatures verify and transactions land on a live validator, and it registers itself like any installed wallet extension.

This package is private to the workspace and is not published.

> [!WARNING]
> This is a testing tool, not a wallet for agents to hold funds. In `auto` mode it approves every request, and the generated init script embeds its secret key in plain text. Use throwaway keys on devnet or a local validator only.

## Agent-browser

Generate an init script, fund the printed address, and load the script before the page. The script bundles `@solana/web3.js-signature-schemes`, so build that package and `@solana/web3.js` first:

```shell
pnpm --filter @solana/web3.js run compile:typedefs && pnpm --filter @solana/web3.js run compile:js
pnpm --filter @solana/web3.js-signature-schemes run compile:js

just test-wallet-script --out wallet.js
# test wallet 8p9T…rjVo (auto) -> http://127.0.0.1:8899

surfpool start --airdrop 8p9T…rjVo
agent-browser --init-script wallet.js open http://localhost:3000
```

The wallet shows up as **Test Wallet** in any dApp that discovers wallets through the Wallet Standard registry, such as [`examples/wallet-adapter`](../../examples/wallet-adapter) (run it with `NEXT_PUBLIC_RPC_URL=http://127.0.0.1:8899`).

The default Ed25519 account signs legacy, v0, v1 and v2 transactions, and v2 needs an RPC that supports it.

| Option              | Default                 | Description                                                             |
| ------------------- | ----------------------- | ----------------------------------------------------------------------- |
| `--keypair <path>`  | a fresh keypair         | Solana CLI keypair JSON                                                 |
| `--scheme <scheme>` | `ed25519`               | `ed25519` or `ml-dsa-44`, see [ML-DSA-44 accounts](#ml-dsa-44-accounts) |
| `--rpc <url>`       | `http://127.0.0.1:8899` | Endpoint `solana:signAndSendTransaction` submits to                     |
| `--chain <chain>`   | every `solana:` cluster | Advertised chain, repeatable                                            |
| `--mode <mode>`     | `auto`                  | `auto` signs immediately, `manual` waits for approval                   |
| `--delay <ms>`      |                         | Wait before each `auto` approval, for demos and loading states          |
| `--name <name>`     | `Test Wallet`           | Wallet name                                                             |
| `--out <path>`      | stdout                  | Output file                                                             |

### Manual approvals

With `--mode manual`, every connect and signing request waits until the agent decides it through `window.__testWallet`. Silent connects (autoconnect) never prompt: they return only accounts the agent already approved, so autoconnect finds nothing until a regular connect is approved. In `auto` mode they connect right away. An invalid `solana:signIn` or `solana:signOffchainMessage` request rejects without waiting.

```shell
agent-browser eval 'window.__testWallet.pending()'
# [{"id":2,"method":"solana:signAndSendTransaction","inputs":[{"account":"3DdX…FkJu",
#   "feePayer":"3DdX…FkJu","instructions":1,"programs":["1111…1111"],"version":0}]}]

agent-browser eval 'window.__testWallet.approve(2)'
agent-browser eval 'window.__testWallet.reject(3)'   # dApp sees "The user rejected the request"
```

`window.__testWallet` also exposes `address`, `mode` and `setMode('auto' | 'manual')`.

## ML-DSA-44 accounts

With `--scheme ml-dsa-44` the wallet has one ML-DSA-44 account ([SIMD-0759](../web3.js-transaction-v2/README.md)) instead of an Ed25519 one. Its key is derived from the first 32 bytes of the keypair, and the printed address is the typed signer address to fund. The account signs only v2 transactions, so the wallet advertises only transaction version `2`. It signs in and signs messages with version 2 offchain messages, and has no `solana:signMessage`. The wallet works with an RPC that supports v2 transactions:

```shell
just test-wallet-script --scheme ml-dsa-44 --rpc <v2 cluster RPC URL> --out wallet.js
```

### Wallet Standard assumptions

The Wallet Standard has no ML-DSA-44 support, so the wallet follows a [draft](https://github.com/amilz/wallet-standard/pull/1) that may change:

- An ML-DSA-44 account has its typed signer address as `address` and its 1,312-byte public key as `publicKey`.
- `solana:typedSigner` describes connected accounts: `getTypedSigner(address)` returns the signature scheme, address and public key, and the bump of an ML-DSA-44 account.
- `solana:signTransaction` and `solana:signAndSendTransaction` have version `2.0.0` when they support v2 transactions.
- The `signature` that `solana:signAndSendTransaction` returns for a v2 transaction is the 32-byte transaction ID followed by 32 bytes of `0xff`.
- A wallet with an ML-DSA-44 signer has version `2.0.0` of `solana:signIn` and of `solana:signOffchainMessage`, which signs offchain message versions `1` and `2`. Only an ML-DSA-44 signer gives a wallet these versions. A wallet with only Ed25519 signers has versions `1.1.0` and `1.0.0`: it ignores `messageVersion` and signs version `1` offchain messages, and it signs raw Sign In With Solana when `useOffchainMessage` is omitted.
- An ML-DSA-44 account lists `solana:signIn` and `solana:signOffchainMessage` when the wallet has them, but never `solana:signMessage`. It signs only version 2 offchain messages, with its address as the ML-DSA-44 context string.
- The outputs of the `2.0.0` message features have a `signatureType`, and their `signature` is the signature alone: 64 bytes for Ed25519, 2,420 bytes for ML-DSA-44.
- Version `2.0.0` of `solana:signIn` requires `useOffchainMessage` with `messageVersion` `1` or `2`, and signs an offchain message whose only signer is the account. Without an `address`, it picks the first account that can sign that version.
- On a wallet with an ML-DSA-44 signer, an approved sign-in connects its accounts, so `solana:typedSigner` describes the signed-in account without a `standard:connect` first.
- For a version 2 offchain message, `requiredSigners` has 1 to 255 distinct 32-byte addresses, the account's among them, and `message` is non-empty text without unpaired surrogates. For a version 1 message, a `2.0.0` wallet also requires 32-byte `requiredSigners` entries that include the account.
- Version `2.0.0` of `solana:signOffchainMessage` rejects a message whose first line is that of a sign-in message for a domain other than the page's host.

Not implemented: the draft's rules for which inputs `solana:signMessage` must reject, and rejecting a `solana:signIn` input whose `domain` isn't the app's.

## Tests

`createTestWallet` builds the same wallet in-process, for registering with `getWallets().register(wallet)` in tests:

```ts
import {createTestWallet} from '@solana/test-wallet';

const {approvals, signers, wallet} = await createTestWallet({
  features: ['standard:connect', 'solana:signTransaction'],
  mode: 'manual',
});
```

`signers` takes Ed25519 and ML-DSA-44 signers in any mix. `createMlDsa44Signer` derives an ML-DSA-44 signer from a 32-byte seed, and needs `solana:typedSigner` among the features and `2` among the supported transaction versions:

```ts
import {createMlDsa44Signer, createTestWallet} from '@solana/test-wallet';

const {wallet} = await createTestWallet({
  features: [
    'standard:connect',
    'solana:signTransaction',
    'solana:typedSigner',
  ],
  signers: [await createMlDsa44Signer(seed)],
  supportedTransactionVersions: [2],
});
```

In a wallet with `solana:signIn` or `solana:signOffchainMessage`, every ML-DSA-44 signer must come from `createMlDsa44Signer`.

A sign-in without a `domain` takes `window.location.host`, and a `2.0.0` wallet also reads it for an offchain message whose first line is that of a sign-in message. A test that does either outside a browser-like environment needs a `window`.
