# `@solana/web3.js-example-pq`

A Node script that sends a v2 transaction ([SIMD-0759](https://github.com/solana-foundation/solana-improvement-documents/pull/759)) signed with ML-DSA-44, a post-quantum signature scheme, using `@solana/web3.js` for the transaction and its signers and `@solana-program/memo` for the memo instruction:

| Script                                       | What it shows                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`v2-transaction.ts`](src/v2-transaction.ts) | Generates two `MlDsa44Keypair`s and an Ed25519 `Keypair`, airdrops SOL to all three, and builds a `TransactionV2` in which each transfers lamports to a recipient, a memo is attached, and an ML-DSA-44 signer pays the fee, including a small priority fee. Estimates its resource limits with `estimateAndSetResourceLimits`. Signs it with all three, which makes it larger than 4,096 bytes, sends it with `connection.sendTransaction`, confirms it by its transaction ID with `connection.confirmTransaction`, checks the status, reads it back with `connection.getTransaction` and `TransactionV2.from` and checks its ID and signatures, and checks the balances. |

`MlDsa44Keypair` and `TransactionV2` are experimental. See [`@solana/web3.js-transaction-v2`](../../packages/web3.js-transaction-v2/README.md) for the API, the wire format and what is still unsettled.

## Requirements

- The experimental build of `@solana/web3.js`. Only that build exports `MlDsa44Keypair` and `TransactionV2` from the package root. Outside this repository, the `experimental` snapshots of `@solana/web3.js` on npm are that build.
- A cluster whose validators implement SIMD-0759 and accept 8,192-byte transactions (SIMD-0742), with the Memo program deployed and an RPC that serves airdrops. The script defaults to `https://edgenet.solana.com`, a test cluster that does. No released validator implements SIMD-0759, so `solana-test-validator` rejects the transaction.

## Run

Build web3.js with `WEB3JS_EXPERIMENTAL=1`, then run the script:

```shell
WEB3JS_EXPERIMENTAL=1 pnpm --filter @solana/web3.js compile:js
pnpm --filter @solana/web3.js-example-pq start
```

The script exits non-zero if an assertion fails. Set `RPC_URL` to use another cluster. Every run funds new accounts, so nothing has to exist on the cluster beforehand.

Typechecking needs the experimental type declarations, so it has its own script that the workspace-wide `test:typecheck` does not run:

```shell
WEB3JS_EXPERIMENTAL=1 pnpm --filter @solana/web3.js compile:typedefs
pnpm --filter @solana/web3.js-example-pq test:typecheck:experimental
```

Both builds write to `packages/web3.js/lib`. Run `compile:typedefs` and `compile:js` again without the variable to restore the regular build.

## Differences from an Ed25519 transaction

- An ML-DSA-44 public key is 1,312 bytes, so the account is `keypair.signerAddress`, a 32-byte address derived from the public key. Fund and reference that address.
- `TransactionV2` takes its resource limits and priority fee from its message config, as a version 1 transaction does. Set them with `setComputeUnitLimit`, `setLoadedAccountsDataSizeLimit` and `setPriorityFeeLamports`. An unset compute unit limit or loaded accounts data size limit budgets zero, so set both; `estimateAndSetResourceLimits` sets both from a simulation.
- `sign` accepts `MlDsa44Keypair`s and Ed25519 `Keypair`s together. One ML-DSA-44 signature adds 3,734 bytes to the transaction, so the two here need a cluster that accepts more than 4,096 bytes.
- The transaction is identified by `transaction.id`, a hash of its message as 64 hexadecimal characters, not by its fee payer's signature. `sendTransaction` returns that ID, and `confirmTransaction`, `getSignatureStatus` and `sendAndConfirmRawTransaction` accept it.
- `connection.getTransaction` reads a v2 transaction back only with the `base64` encoding and a `maxSupportedTransactionVersion` of 2 or more, as base64 wire bytes that `TransactionV2.from` parses. It throws for `json` and `jsonParsed`.
