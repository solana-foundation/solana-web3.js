# Experimental build

What `@solana/web3.js@experimental` adds to and changes from the regular v3 release. Everything here is under development and will change.

## Added

- **`TransactionV2`**: builds, signs, serializes and parses v2 transactions ([SIMD-0759](https://github.com/solana-foundation/solana-improvement-documents/pull/759)) in the style of the legacy `Transaction` (`add`, `sign`, `partialSign`, `serialize`, `from`).
  - Estimate and set compute unit and loaded account data limits with `estimateAndSetResourceLimits(connection)`, or set them with `setComputeUnitLimit` and `setLoadedAccountsDataSizeLimit`. Unset limits budget zero.
  - Set the priority fee with `setPriorityFeeLamports`, a total in lamports. `ComputeBudgetProgram` instructions do nothing in a v2 transaction.
  - Set limits and fees before signing. Changing them discards signatures.
- **`MlDsa44Keypair`**: an ML-DSA-44 signer, created with `generate()` or `fromSeed(seed)`. Fund and reference its `signerAddress`. It can sign the same transaction as an Ed25519 `Keypair`.
- **`TransactionId`**: v2 transactions are identified by `transaction.id`, a hash of the message, instead of the first signature. The format comes from [sRFC 19](https://github.com/solana-foundation/SRFCs/discussions/19), a draft.
- **Signature schemes**: `ED25519`, `ML_DSA_44`, `FALCON_512`, `SLH_DSA_SHA2_128S` and `SLH_DSA_SHA2_128F` generate keys, sign and verify raw bytes. Only Ed25519 and ML-DSA-44 can sign v2 transactions.

## Changed

- `Connection.sendTransaction`, `simulateTransaction` and `getFeeForMessage` accept a `TransactionV2`. Sign it before sending.
- `Connection` methods that take a transaction signature, such as `confirmTransaction`, `getSignatureStatus` and `onSignature`, also accept a `TransactionId`.
- `Connection.getTransaction`, `getTransactions` and `getBlock` return v2 transactions only with `encoding: 'base64'` and a `maxSupportedTransactionVersion` of 2 or more. Parse the bytes with `TransactionV2.from`.
- `@solana/kit` is pinned to an experimental Kit snapshot.

## More

- [`TransactionV2` and `MlDsa44Keypair`](../packages/web3.js-transaction-v2/README.md): usage, wire format and what is unsettled
- [Signature schemes](../packages/web3.js-signature-schemes/README.md)
- [Wallet adapter](../packages/wallet-adapter/README.md#v2-transactions-and-typed-signers): v2 transactions, ML-DSA-44 accounts, and version 2 offchain messages and sign-in from a connected wallet
- [Example script](../examples/pq/README.md) that sends a v2 transaction on edgenet
