# `@solana/web3.js-transaction-v2`

Experimental v2 transactions with typed signers ([SIMD-0759](https://github.com/solana-foundation/solana-improvement-documents/pull/759)) for [`@solana/web3.js`](https://github.com/solana-foundation/solana-web3.js) v3. A v2 transaction is a v1 transaction (SIMD-0385) whose signers may each sign with Ed25519 or ML-DSA-44 (FIPS 204), a post-quantum signature scheme.

## Status

This package is private and not published on its own. SIMD-0759 has status Idea, so the wire format, address derivation and limits may change. It exists to test against clusters that run a SIMD-0759 implementation.

The Rust reference implementation is the SDK in [`blueshift-gg/solana-sdk`](https://github.com/blueshift-gg/solana-sdk) (branch `transaction-v2`) and the validator in [`apfitzge/agave`](https://github.com/apfitzge/agave) (branch `pq_tx_sdk_integration`, proposed as [anza-xyz/agave-block-production#131](https://github.com/anza-xyz/agave-block-production/pull/131) behind the feature gate `enable_tx_v2`). The tests include its seed-to-address and v2 message vectors, and this package has been exercised against a test cluster running that validator.

## Experimental build of `@solana/web3.js`

Building `@solana/web3.js` with `WEB3JS_EXPERIMENTAL=1` set bundles this package and `@solana/web3.js-signature-schemes` into its entry point, as the `experimental` snapshots on npm are. That build exports everything here from the root alongside the regular API:

```ts
import {Connection, MlDsa44Keypair, TransactionV2} from '@solana/web3.js';
```

Without the variable, `@solana/web3.js` builds without any of this package.

[`examples/pq`](../../examples/pq/README.md) is a script that sends a v2 transaction with that build.

## Usage

An ML-DSA-44 signer pays fees and signs from a 32-byte account address derived from its 1,312-byte ML-DSA public key. Fund and reference `signerAddress`.

```ts
import {Connection, PublicKey, SystemProgram} from '@solana/web3.js';
import {MlDsa44Keypair, TransactionV2} from '@solana/web3.js-transaction-v2';

const connection = new Connection('<v2 cluster RPC URL>', 'confirmed');
const payer = await MlDsa44Keypair.fromSeed(seed); // 32 secret bytes
const recipient = new PublicKey('<recipient address>');

const {blockhash} = await connection.getLatestBlockhash();
const transaction = new TransactionV2({
  feePayer: payer.signerAddress,
  recentBlockhash: blockhash,
}).add(
  SystemProgram.transfer({
    fromPubkey: payer.signerAddress,
    toPubkey: recipient,
    lamports: 1_000_000,
  }),
);

await transaction.estimateAndSetResourceLimits(connection);
transaction.setPriorityFeeLamports(5_000n);
await transaction.sign(payer);
const transactionId = await connection.sendTransaction(transaction);
```

`MlDsa44Keypair.generate()` creates a keypair from a random seed, which `keypair.seed` returns for `MlDsa44Keypair.fromSeed` to restore. The message config holds four values, each set by its own method that changes only that value and unsets it when given `undefined`: `setComputeUnitLimit`, `setLoadedAccountsDataSizeLimit`, `setPriorityFeeLamports` and `setHeapSize`. They follow v1 rules: leaving the compute unit limit or the loaded accounts data size limit unset budgets zero compute units or zero bytes of loaded account data. Each throws, leaving the transaction unchanged, for a value the message cannot carry as written: Kit's rules for `setComputeUnitLimit` (an integer up to 1,400,000) and `setHeapSize` (a multiple of 1,024 from 32 KiB to 256 KiB), a `setLoadedAccountsDataSizeLimit` value that is not a u32 integer, or a `setPriorityFeeLamports` value that is not a u64 bigint. The reference validator charges 5,000 lamports per signature, whatever its scheme.

`estimateAndSetResourceLimits` simulates the transaction with Kit's resource limit estimator and sets `computeUnitLimit` and `loadedAccountsDataSizeLimit` from the compute units and loaded account data it used. The compute unit limit gets headroom for the difference between simulation and execution: the greater of 300 compute units and a margin that falls linearly from 10% to 2% at 500,000 compute units and above, as `@solana/kit-plugin-rpc` applies by default. The limit is capped at 1,400,000. Pass `getComputeUnitLimitFromEstimate` to choose another, such as `units => units` for none. The loaded accounts data size limit gets no headroom, so a transaction that loads accounts whose size changes may need a larger limit from `setLoadedAccountsDataSizeLimit`. A limit that is unset or 0, the provisory value, is replaced, as is a compute unit limit of 1,400,000; any other value is kept, and the other config values are untouched. Calling `setComputeUnitLimit(0)` and `setLoadedAccountsDataSizeLimit(0)` while building reserves the config bytes, so size checks are accurate before estimating. The simulation skips signature verification and, unless the first instruction advances a durable nonce, replaces the blockhash, so it needs no signatures, but a change to the config discards every signature: estimate and set the priority fee before signing. It takes any Kit client with an `rpc`, which a `Connection` is, and the RPC must support v2 transactions.

Compute Budget program instructions do nothing in a v1 or v2 transaction. Agave derives the compute budget and priority fee only from the message config (`VersionedTransactionConfiguration::V1` in `runtime-transaction/src/transaction_meta.rs`), so `ComputeBudgetProgram.setComputeUnitLimit` and `setComputeUnitPrice` instructions are ignored, cost bytes and compute, and pay no priority fee. Use `TransactionV2`'s `setComputeUnitLimit` and `setPriorityFeeLamports` instead. `setPriorityFeeLamports` takes a total fee in lamports, unlike `ComputeBudgetProgram.setComputeUnitPrice`, which is a price in micro-lamports per compute unit.

`serialize()` requires a signature from every required signer unless given `{requireAllSignatures: false}` (see [Reading and co-signing](#reading-and-co-signing)), and does not verify them; call `verifySignatures()` first to check every signature against the message.

`connection.sendTransaction(transaction)` takes no signers and sends what `serialize()` returns, so sign the transaction first. `connection.simulateTransaction(transaction)` simulates an unsigned or partially signed transaction, and requires every signature only with `{sigVerify: true}`. `connection.getFeeForMessage(transaction)` returns the fee for the message that `serializeMessage()` returns; pass the transaction, not `transaction.message`, which serializes as a v1 message.

### Mixed signers

Ed25519 `Keypair`s and `MlDsa44Keypair`s sign the same transaction. Here an ML-DSA-44 signer pays fees for a transfer out of an Ed25519 account:

```ts
import {Keypair} from '@solana/web3.js';

const owner = await Keypair.generate();
const transaction = new TransactionV2({
  feePayer: payer.signerAddress,
  recentBlockhash: blockhash,
})
  .add(
    SystemProgram.transfer({
      fromPubkey: owner.publicKey,
      toPubkey: recipient,
      lamports: 1_000_000,
    }),
  )
  .setComputeUnitLimit(10_000)
  .setLoadedAccountsDataSizeLimit(1_000_000);

await transaction.sign(payer, owner);
```

`sign` discards any signatures the transaction already has before it signs, so they are gone even when signing fails; `partialSign` keeps them. When `feePayer` is not set, the first signer passed to the latest `sign` call pays the fee and `feePayer` stays `undefined`. A signature made elsewhere over `transaction.serializeMessage()` is added with `addSignature`:

```ts
await transaction.addSignature(owner.publicKey, {
  scheme: 'ed25519',
  signature: await owner.signBytes(transaction.serializeMessage()),
});
```

An ML-DSA-44 signature made elsewhere must use the pure ML-DSA variant with the signer's 32-byte address as its context string, as `MlDsa44Keypair.signBytes` does. For a key held elsewhere, Kit's `getTypedSignerAddress({publicKey, scheme: ML_DSA_44_SIGNATURE_SCHEME})` derives that address and its canonical bump from the bare public key. `addSignature` rejects an Ed25519 signature of 64 zero bytes, which the wire format uses for a missing signature.

`transaction.signatures` lists each required signer's `publicKey` in address order with its `signature`, or `null` where it is missing.

### Reading and co-signing

`await TransactionV2.from(bytes)` parses a wire transaction. Unlike the legacy `Transaction.from`, it is async. The result keeps the original message bytes, so a signer that signs it with `partialSign` signs exactly what the others signed, and `serialize()` reproduces the input, with `{requireAllSignatures: false}` when a signature is missing.

A change to the message bytes discards every signature. Setting the fee payer, blockhash, instructions or config recompiles the message from those fields; the signatures survive only if the recompiled bytes are identical, which is not guaranteed for a parsed transaction, as recompiling can reorder its accounts.

`transaction.message` decodes the message for inspection as a `MessageV1`; its own `serialize()` returns the v1 encoding (version byte 0x81), which is not what signers sign. `message` and `signatures` throw until the transaction has a fee payer and a blockhash.

To hand a partially signed transaction to a co-signer, serialize it with `{requireAllSignatures: false}`. Each missing signature is written as an Ed25519 typed signature of 64 zero bytes, whatever scheme its signer uses, as Kit's `getTransactionEncoder()` writes it, and `TransactionV2.from` reads that back as a `null` signature:

```ts
await transaction.partialSign(payer);
const partiallySigned = transaction.serialize({requireAllSignatures: false});

// The co-signer:
const received = await TransactionV2.from(partiallySigned);
await received.partialSign(owner);
const wireTransaction = received.serialize();
```

The size limit applies to the bytes written. A missing ML-DSA-44 signature takes 65 bytes in place of the 3,734 it takes once signed, so a partially signed transaction can fit a limit that the fully signed one exceeds.

### Kit signers

`createTypedSigner` from `@solana/kit` makes an `MlDsa44Keypair` a Kit signer for v2 messages built with `createTransactionMessage({version: 2})`. Kit derives the same address and canonical bump as `signerAddress` and `bump`, and the context it passes to `sign` is that address, which `signBytes` already uses:

```ts
import {createTypedSigner, ML_DSA_44_SIGNATURE_SCHEME} from '@solana/kit';

const signer = await createTypedSigner({
  publicKey: payer.mlDsaPublicKey,
  scheme: ML_DSA_44_SIGNATURE_SCHEME,
  sign: message => payer.signBytes(Uint8Array.from(message)),
});
// signer.address === payer.signerAddress.toBase58()
```

It signs alongside Ed25519 `KeyPairSigner`s with `signTransactionMessageWithSigners`. Kit's signing functions throw for a v2 transaction larger than 8,192 bytes once signed; `getTransactionMessageSize` returns that signed size before anyone signs. `TransactionV2.from` parses the bytes Kit's `getTransactionEncoder()` writes for the result, and its `id` is what Kit's `getSignatureFromTransaction` returns once the fee payer has signed. Kit has no ML-DSA-44 cryptography of its own and does not verify signatures; check a Kit-signed transaction with `verifySignatures()`. Kit's message compiler orders accounts differently from `TransactionV2`, so the two can compile different message bytes from the same instructions.

## Wire format

The message is a v1 message with version byte 0x82:

```text
1 B         version byte = 0x82
1 B         num_required_signatures (1..12)
1 B         num_readonly_signed
1 B         num_readonly_unsigned
4 B         config mask
32 B        recent blockhash
1 B         instruction count
1 B         address count
32 B x N    addresses (signers first, fee payer at index 0)
4 B x K     config values (one per set mask bit)
4 B x I     instruction headers: program_id idx (1) | acct count (1) | data len (2)
variable    instruction payloads: acct indices, then data
```

Each signer signs the message bytes. One typed signature per required signer follows, in address order, ending exactly at the end of the transaction:

```text
Ed25519:    0x00 | signature (64)                                    = 65 B
ML-DSA-44:  0x01 | bump (1) | public key (1,312) | signature (2,420) = 3,734 B
```

A missing signature is written as `0x00` followed by 64 zero bytes, whatever scheme its signer uses.

A message has at most 64 addresses, 64 instructions and 255 accounts per instruction, and no address appears twice. `TransactionV2` throws when it compiles or parses a message that breaks these rules or the signer count.

An ML-DSA-44 signer's address is the off-curve System Program address derived from the seeds `"typed-signer"`, `[0x01]`, `sha256(public_key)` and `[bump]`; `MlDsa44Keypair` uses the canonical bump. `fromSeed` derives the key as `ML-DSA.KeyGen_internal(sha256("solana-ml-dsa-44-key-derive-v1" || seed))`, and, as SIMD-0759 requires, signatures use the pure ML-DSA variant with the signer's 32-byte address as the context string, so a signature made for one bump's address is never valid for another. Key generation, signing and verification use `ML_DSA_44` from [`@solana/web3.js-signature-schemes`](../web3.js-signature-schemes/README.md).

## Unsettled

### Transaction ID

An ML-DSA-44 signature is 2,420 bytes and randomized, so the first signature no longer identifies a transaction, and SIMD-0759 defines no ID of its own. `transaction.id` returns the ID that [sRFC 19](https://github.com/solana-foundation/SRFCs/discussions/19) (draft) defines: `BLAKE3("solana-tx-message-v1" || message bytes)`, 32 bytes, as 64 lowercase hex characters. It depends only on the message, so it is known before anyone signs and stays the same when a signer signs again. Like `message`, it throws until the transaction has a fee payer and a blockhash. The sRFC is a draft, so the hash, the hex text format and how RPC methods accept the ID may change.

For a v2 transaction, the reference RPC's `sendTransaction` returns this hex ID, and its `getSignatureStatuses`, `getTransaction`, `getSignaturesForAddress` (`before` and `until`) and `signatureSubscribe` accept it in place of a signature; `getTransaction` also needs `maxSupportedTransactionVersion`, such as 255. Its `getSignaturesForAddress` results and `logsSubscribe` notifications carry the ID in their `signature` field, which `connection.getSignaturesForAddress` and `connection.onLogs` return unchanged.

`Connection` accepts the ID wherever it accepts a transaction signature for those methods, typed as `TransactionId`. `connection.sendTransaction` and `connection.sendRawTransaction` return it unchanged; `connection.confirmTransaction`, with a signature string or any confirmation strategy, `connection.getSignatureStatus`, `connection.getSignatureStatuses`, `connection.getSignaturesForAddress`, `connection.onSignature` and `sendAndConfirmRawTransaction` pass it to the RPC:

```ts
const {blockhash, lastValidBlockHeight} = await connection.getLatestBlockhash();
// Build and sign `transaction` with this blockhash, as above.
const transactionId = await sendAndConfirmRawTransaction(
  connection,
  transaction.serialize(),
  {blockhash, lastValidBlockHeight, signature: transaction.id},
);
```

A string that is neither a base58 signature nor 64 lowercase hex characters gets the same error as a malformed signature.

`Connection` reads a v2 transaction back only as wire bytes, which `TransactionV2.from` parses. Request the `base64` encoding with a `maxSupportedTransactionVersion` of 2 or more:

```ts
const response = await connection.getTransaction(transactionId, {
  encoding: 'base64',
  maxSupportedTransactionVersion: 2,
});
if (response !== null) {
  // response.version === 2
  const [base64] = response.transaction;
  const transaction = await TransactionV2.from(Buffer.from(base64, 'base64'));
  // transaction.id === transactionId
  await transaction.verifySignatures();
}
```

`connection.getTransaction`, `getTransactions`, `getBlock` with full transaction details, and `connection.onBlock` notifications with full transaction details carry a v2 transaction that way, with `version: 2` and a `transaction` of `[base64, 'base64']`. `onBlock` notifications carry it with the `base58` encoding too, as `[base58, 'base58']`. In every other shape, which is the `json` and `jsonParsed` encodings and blocks with `transactionDetails: 'accounts'`, a v2 transaction makes the request throw `Unsupported transaction version: 2. A version 2 transaction can only be read as wire bytes: request the 'base64' encoding, with 'full' transaction details for a block`, and makes `onBlock` log that error and skip the block's notification. How those shapes write a typed signature is unsettled: one build of the reference RPC writes a base58 string of the whole typed signature and a later one an object that names its scheme. Blocks with `transactionDetails: 'signatures'` or `'none'` carry no versions and are returned as before. `VersionedTransaction.deserialize` rejects the v2 wire format.

### Bump

Validators accept any bump that derives an off-curve signer address, and so does `TransactionV2.from`. Wallets should use the canonical bump so funds are not split across addresses, but the derivation itself may change.

### Size limit

A `TransactionV2` has a `sizeLimit` of 4,096, 8,192 or 12,288 bytes, set with `new TransactionV2({sizeLimit})` or `TransactionV2.from(bytes, {sizeLimit})`; any other value throws. `serialize()` and `from` throw for a transaction larger than its limit. The default, `DEFAULT_TRANSACTION_V2_SIZE_LIMIT`, is 8,192, the limit SIMD-0742 proposes.

The reference validator caps v1 and v2 transactions at 4,096 bytes, or at 8,192 bytes once SIMD-0742's `increase_tx_v1_size_limit` feature (`8KTXNkRZFexjDHadwxurDbhuchNWptwkzPxVTgVDCMy9`) is active. Its RPC rejects a larger transaction with `decoded data too large: N bytes (max: M bytes)`, even with `skipPreflight`, and admits more than 1,232 bytes only in base64-encoded input. web3.js's `sendRawTransaction` sends base64 and applies no size or version check of its own, so set `sizeLimit` to the cluster's limit to catch an oversized transaction before sending it.

One ML-DSA-44 signer within 4,096 bytes leaves 362 bytes for the message and any Ed25519 signatures. Two ML-DSA-44 signers need at least the 8,192-byte limit, which leaves them 724 bytes.

## Out of scope

- Kit signers (`TransactionSigner`) as arguments to `TransactionV2.sign`, and `@solana/wallet-adapter`.
- Full validation of parsed transactions. `TransactionV2.from` is a parser, not a validator: it checks the typed signatures, the message limits and that no address repeats, but not every v1 sanitization rule the validator applies, such as a program id at index 0 or an invalid heap size, so such input fails on the cluster rather than locally.
- Durable nonce helpers and address lookup tables (v1 messages have no lookup tables).
