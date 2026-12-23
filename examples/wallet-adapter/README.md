# `@solana/wallet-adapter-example`

Demo application for [`@solana/wallet-adapter`](../../packages/wallet-adapter), modeled on the original [wallet-adapter example](https://anza-xyz.github.io/wallet-adapter/example/).

It exercises the connect/disconnect/modal/multi buttons, the AutoConnect and network settings, legacy, v0, v1 and experimental v2 transaction sending, transaction signing, message signing, [off-chain message signing](https://docs.anza.xyz/proposals/off-chain-message-signing) and Sign In With Solana. The `/wallet-features` page lists every installed Wallet Standard wallet and the transaction versions and features (signing, OCMS, SIWS, typed signers) it advertises.

```shell
pnpm install
pnpm --filter @solana/web3.js compile:typedefs && pnpm --filter @solana/web3.js compile:js
pnpm --filter @solana/web3.js-signature-schemes compile:js
pnpm --filter @solana/web3.js-transaction-v2 compile:js
pnpm --filter @solana/wallet-adapter compile:js
pnpm --filter @solana/wallet-adapter-example dev
```

`pnpm --filter @solana/wallet-adapter-example build` writes a static site to `out/`. Set `BASE_PATH` (and optionally `ASSET_PREFIX`) to serve it from a sub-path, for example `BASE_PATH=/solana-web3.js/wallet-adapter`.

## v2 transactions with an ML-DSA-44 account

> Experimental. See [v2 transactions and typed signers](../../packages/wallet-adapter/README.md#v2-transactions-and-typed-signers) for what the adapter supports.

**Send V2 Transaction** needs a cluster whose validators implement [SIMD-0759](https://github.com/solana-foundation/solana-improvement-documents/pull/759), which the default clusters and a local surfnet do not. The [test wallet](../../packages/test-wallet) provides the ML-DSA-44 account. `NEXT_PUBLIC_RPC_URL` is read at startup, so stop any dev server that is already running before you run the `dev` command below. After the builds above, generate its init script and serve the example against the same cluster:

```shell
just test-wallet-script --scheme ml-dsa-44 --rpc <v2 cluster RPC URL> --out wallet.js
# test wallet <address> (auto) -> <v2 cluster RPC URL>

NEXT_PUBLIC_RPC_URL=<v2 cluster RPC URL> pnpm --filter @solana/wallet-adapter-example dev
```

Fund the printed address on that cluster (if it has a faucet, with `solana airdrop 1 <address> --url <v2 cluster RPC URL>`), then open the example with the script loaded:

```shell
agent-browser --init-script wallet.js open http://localhost:3000
```

Select **Test Wallet**, connect and click **Send V2 Transaction**. The page shows the account's signature scheme as `ml-dsa-44`. **Sign Offchain Message** and **Sign In (Offchain)** work too: they sign version 2 offchain messages, which need no particular cluster, and report the signature's scheme and length. Every other signing and sending button, **Sign In** included, is marked as not supported.

The example imports `TransactionV2` from the private workspace package [`@solana/web3.js-transaction-v2`](../../packages/web3.js-transaction-v2); an application gets the class from the [experimental build](../../docs/experimental.md) of `@solana/web3.js` instead.
