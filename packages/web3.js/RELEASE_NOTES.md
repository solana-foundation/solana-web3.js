# Release Notes for 3.0.0

These notes summarize the user-facing changes that landed since 1.98.4.

## Highlights

- `Connection` now runs on typed Solana Kit HTTP and websocket transports end-to-end, replacing the older JSON-RPC plumbing while preserving the class-based `web3.js` API shape.
- Websocket subscription setup failures no longer spin through indefinite retry loops; failed opens now become terminal until listener demand changes or the transport reconnects.
- The library has moved much further toward `Uint8Array`-first and async-first behavior, reducing Buffer-specific behavior and aligning signing and verification with WebCrypto/Kit.
- Program and account encode/decode paths have been modernized around codecs and vendored generated program clients.
- Packaging, build, and install flows were refreshed, including esbuild-based bundling, generated `lib/` output for git installs, and updated validator/dependency tooling.

## Migration Reality Check

- The public API is still class-based, but non-trivial TypeScript consumers should still expect broad mechanical migration work. In practice, the largest sources of churn are `bigint` numerics, `Uint8Array` account data, async key/serialization helpers, and readonly RPC results, and more specific SDK types for values such as addresses, blockhashes, slots, lamports, and timestamps.
- For full-app consumers already using most of the class surface, the immediate payoff is usually API modernization and future compatibility rather than a dramatic bundle-size reduction.

## Breaking Changes

- `PublicKey.unique()` was removed.
- Legacy BN-era `PublicKey` constructor inputs such as `PublicKeyData` or `{ _bn: BN }` are no longer accepted.
- `Keypair.generate()`, `Keypair.fromSecretKey(...)`, and `Keypair.fromSeed(...)` are now async. Tests and stories that previously used sync key generation often need to become async or switch to app-local dummy public-key helpers.
- `Keypair.address` is now a Kit branded base58 address string for signer API compatibility. Use `Keypair.publicKey` when you need the web3.js `Address` class methods such as `.toBytes()`, `.equals(...)`, or `.toBase58()`.
- `Transaction.verifySignatures()` is now async and returns a promise.
- `Transaction.serialize()` is now async and must be awaited.
- Remaining sync signing helpers that existed earlier in the range were removed in favor of the async signing surface.
- The legacy `Web3Signer` shape (`{publicKey, secretKey}`) and the `MessageSigner` type alias were removed. The exported `Signer` type is now `MessagePartialSigner & TransactionPartialSigner` from `@solana/kit`, and transaction signing APIs accept any Kit `TransactionPartialSigner`, which `Signer` satisfies. Pass `Keypair` instances or other Kit transaction signers; migrate any remaining `{publicKey, secretKey}` literals via `await Keypair.fromSecretKey(legacySigner.secretKey)`.
- The implicit `Connection` default commitment changed from `finalized` to `confirmed`.
- Many migrated `Connection` methods now return Kit-native `bigint` values instead of legacy `number` values.
- Slot-like and `minContextSlot` inputs were widened to `number | bigint` and now reject unsafe numeric inputs.
- `AccountInfo`-like responses now use `Uint8Array` payloads, readonly wrappers, and `space: bigint` instead of the old mutable `Buffer`-centric shapes.
- The deprecated FeeCalculator surface was removed, including `FeeCalculator`, `getRecentBlockhash`, `getRecentBlockhashAndContext`, and `getFeeCalculatorForBlockhash`.
- The legacy `Account` class was removed.
- `ConnectionConfig.httpAgent` was removed. Pass a custom `fetch` to control the HTTP client.
- The deprecated `Connection` methods `getStakeActivation` (no replacement), `getTotalSupply` (use `getSupply`), `getConfirmedSignaturesForAddress`, and `getConfirmedSignaturesForAddress2` (use `getSignaturesForAddress`) were removed.
- Deprecated BufferLayout-based internals and compatibility surfaces were removed in favor of codec-backed implementations.
- `Connection.getMinimumBalanceForRentExemption(...)` now propagates RPC and transport failures instead of logging a warning and resolving `0n`. Callers that relied on the zero fallback must handle the rejection, because a failed rent query should not be mistaken for a rent-free account.
- `Transaction.add(...)` now narrows its inputs with `instanceof Transaction` instead of the previous `'instructions' in item` duck-typing check. A loose "Transaction-like" object that isn't a real `Transaction` instance is no longer merged at runtime. Plain `{ keys, programId, data }` instruction objects are still accepted and wrapped in a `TransactionInstruction`.

## API And Runtime Changes

### Connection

- HTTP requests now go through typed Kit RPC calls instead of the legacy request pipeline.
- Websocket subscriptions now run on a Kit-backed subscription runtime with stronger request/response shaping and broader payload coverage.
- Websocket subscriptions now match Kit's default 100-subscription channel limit for improved stability.
- Added `Connection.awaitSubscriptionReady(...)` so callers can await websocket subscription establishment, explicit setup failure, or listener invalidation.
- `ClientSubscriptionId`, the id returned by the `Connection.on*` subscription methods, is now exported.
- Shared websocket subscriptions now invalidate readiness per client listener, so removing one deduplicated listener before acknowledgement no longer resolves readiness for the wrong listener.
- Signature-confirmation fallback now treats failed or inactive subscription setup as terminal and continues via `getSignatureStatuses()` when needed.
- `ConnectionConfig.fetch` and `fetchMiddleware` remain available as compatibility hooks on top of the typed HTTP path.
- Additional RPC coverage and stricter typing landed across account, block, transaction, token, simulation, and node metadata methods.
- `Connection.simulateTransaction(...)` now surfaces the RPC's `fee`, `preBalances`, `postBalances`, `preTokenBalances`, `postTokenBalances`, and `loadedAddresses` on the simulation result when the RPC returns them, matching Kit's simulation response.
- Repeated `getBlockHeight` calls with equivalent arguments are now coalesced.
- `getSignatureStatuses` and `getSignatureStatus` accept optional `commitment` and `minContextSlot`, and `searchTransactionHistory` is now optional. `getTransaction`, `getParsedTransaction`, and their batch variants accept `minContextSlot`. Nodes running Agave without anza-xyz/agave#15091 ignore the new fields.
- `getLeaderSchedule` accepts `keyByVoteAccount` to key the returned schedule by vote account instead of validator identity. Nodes running Agave without anza-xyz/agave#13796 ignore the field.
- Added `Connection.getTransactionsForAddress`, backed by Kit's `getTransactionsForAddress` RPC method. It supports server-side filters (slot, block time, signature, status, token accounts), sorting, and cursor-based pagination, and returns signature-level results by default or full transactions with `transactionDetails: 'full'` (`json` maps to `VersionedTransactionResponse`, `jsonParsed` to `ParsedTransactionWithMeta`, and `base64` returns the encoded wire transaction with mapped meta). This is not a native validator RPC method, so it only works against RPC providers that implement it.
- `getTransaction` and `getTransactions` accept an `encoding` of `'json'` (default, `VersionedTransactionResponse`), `'jsonParsed'` (`ParsedTransactionWithMeta`), or `'base64'` (the encoded wire transaction with mapped meta as a `Base64TransactionResponse`). The new `GetTransactionWithEncodingConfig` type describes the full config.
- `getParsedTransaction` and `getParsedTransactions` are deprecated. Call `getTransaction` or `getTransactions` with `encoding: 'jsonParsed'` instead.
- `getBlock` accepts an `encoding` of `'json'` (default, `VersionedBlockResponse`), `'jsonParsed'` (`ParsedBlockResponse`), or `'base64'` (a `Base64BlockResponse` whose transactions carry the encoded wire transaction with mapped meta) when `transactionDetails` is omitted or `'full'`. The new `GetBlockWithEncodingConfig` type describes the full config.
- `getParsedBlock` is deprecated. Call `getBlock` with `encoding: 'jsonParsed'` instead. In `accounts` mode it no longer sends `encoding: 'jsonParsed'`, which Agave ignores in that mode, and its errors now read `failed to get confirmed block`.
- Transaction meta returned by `getTransaction`, `getTransactions`, full-detail `getTransactionsForAddress`, full-detail `getBlock`, and block subscriptions carries the optional `loadedAccountsDataSize` (`number`), the bytes of account data the runtime loaded while executing the transaction. Nodes running Agave 5.0+ report it; older nodes and `transactionDetails: 'accounts'` responses omit it.
- `getTransaction` and `getTransactions` responses (`TransactionResponse`, `VersionedTransactionResponse`, `ParsedTransactionWithMeta`, and `Base64TransactionResponse`) carry an optional `transactionIndex`, the transaction's 0-based position within its block. Nodes running Agave before v4.0.0 omit it.
- `getBlock` responses in every `transactionDetails` mode and encoding, `getBlockSignatures`, and `onBlock` notifications carry an optional `numRewardPartitions` (`bigint`) on epoch-boundary blocks with partitioned rewards.
- `simulateTransaction` accepts `base64+zstd` and `jsonParsed` for `accounts.encoding` and forwards the requested encoding to the RPC. With `jsonParsed`, returned `accounts` data is `ParsedAccountData` when the RPC can parse the account and a base64 data tuple otherwise.
- `simulateTransaction` accepts `innerInstructionsEncoding` (`'json'` or `'jsonParsed'`). With `'json'`, nodes running Agave 4.5+ return compiled inner instructions (`CompiledInnerInstruction`: `programIdIndex`, account indexes, and base58 `data`) and `innerInstructions` is typed `ParsedInnerInstruction[] | CompiledInnerInstruction[]`; older nodes ignore the option and return parsed inner instructions. `SimulatedTransactionResponse` takes an optional second type parameter for the inner instruction shape, defaulting to `ParsedInnerInstruction[]`.
- The RPC response `Context` carries an optional `apiVersion`, the software version of the node that served the response, when the node reports it. Agave reports it only on HTTP responses, so websocket notification contexts omit it, as do `confirmTransaction` results settled by a signature notification rather than a `getSignatureStatuses` check.
- Types derived from Kit pick up fields that Kit 8.7 added: `InflationReward` gains optional `commissionBps` and `blockRewardAmount`, and transaction meta in `transactionDetails: 'accounts'` blocks and block notifications gains `rewards`.
- `getStakeMinimumDelegation`, `getBlocks`, and `getBlocksWithLimit` accept `minContextSlot`, and `requestAirdrop` accepts `recentBlockhash` to choose the blockhash its airdrop transaction uses instead of the node's latest confirmed one. Each is sent only when set.
- `getTokenAccountsByOwner` and `getTokenAccountsByDelegate` accept an `encoding` of `'base64'` (default) or `'jsonParsed'`, which returns each account's data as `ParsedAccountData`. `dataSlice` only applies to `'base64'`. The new `GetTokenAccountsByOwnerWithEncodingConfig` and `GetTokenAccountsByDelegateWithEncodingConfig` types describe the full configs.
- `getParsedTokenAccountsByOwner` is deprecated. Call `getTokenAccountsByOwner` with `encoding: 'jsonParsed'` instead.
- `getAccountInfo`, `getAccountInfoAndContext`, `getMultipleAccountsInfo`, and `getMultipleAccountsInfoAndContext` accept an `encoding` of `'base64'` (default, `Uint8Array` data) or `'jsonParsed'`, which returns `ParsedAccountData` when the RPC can parse the account and `Uint8Array` otherwise. Missing accounts are still `null`, and `dataSlice` only applies to `'base64'`. The new `GetAccountInfoWithEncodingConfig` and `GetMultipleAccountsWithEncodingConfig` types describe the full configs.
- `getParsedAccountInfo` and `getMultipleParsedAccounts` are deprecated. Call `getAccountInfoAndContext` or `getMultipleAccountsInfoAndContext` with `encoding: 'jsonParsed'` instead.
- `getProgramAccounts` accepts an `encoding` of `'base64'` (default, `Uint8Array` data) or `'jsonParsed'`, which returns `ParsedAccountData` when the RPC can parse the account and `Uint8Array` otherwise. `filters` and `withContext` work with both encodings, and `dataSlice` only applies to `'base64'`. The new `GetProgramAccountsWithEncodingConfig` type describes the full config.
- `getParsedProgramAccounts` is deprecated. Call `getProgramAccounts` with `encoding: 'jsonParsed'` instead.
- Many RPC arrays and nested collections are now readonly, so code that mutates in place may need to spread or clone first.

### Addresses, transactions, and signing

- `PublicKey` remains the primary address type; the `Address` class shipped in earlier 3.0.0 release candidates has been removed. `PublicKey.toBase58()` returns the kit-branded `Address` string.
- `Keypair` implements Kit's `KeyPairSigner` interface. It exposes `address`, `keyPair`, `signMessages(...)`, and `signTransactions(...)`, and can be passed directly to Kit APIs and generated program clients that accept a `TransactionSigner` or `KeyPairSigner`.
- `Keypair.address` is Kit's branded `Address` string (base58). `Keypair.publicKey` remains the web3.js `PublicKey` object for class-based address operations.
- The exported `Signer` type is now `MessagePartialSigner & TransactionPartialSigner` from `@solana/kit`. The legacy `{publicKey, secretKey}` shape is no longer accepted by `Transaction.sign(...)`, `Transaction.partialSign(...)`, `VersionedTransaction.sign(...)`, `Connection.sendTransaction(...)`, `Connection.simulateTransaction(...)`, or `sendAndConfirmTransaction(...)`. All of these accept any Kit `TransactionPartialSigner` (`Signer`, what `Keypair` provides, satisfies it) and assert transaction-signing capability at runtime; `Transaction.sign(...)`, `Transaction.partialSign(...)`, and `VersionedTransaction.sign(...)` sign through Kit's `partiallySignTransactionWithSigners`, deriving the blockhash or durable nonce lifetime from the compiled message; `VersionedTransaction.sign(signers, {lastValidBlockHeight})` forwards the block height to signers that need it. Message-only signers (`MessagePartialSigner` without `signTransactions`) are rejected. Pass `Keypair` instances or any other Kit `TransactionPartialSigner`.
- `Transaction.sign(...)`, `Transaction.partialSign(...)`, `VersionedTransaction.sign(...)`, `Connection.sendTransaction(...)`, `Connection.simulateTransaction(...)`, and `sendAndConfirmTransaction(...)` can now sign with compatible Kit signer objects.
- Verification is now WebCrypto/Kit-backed and async-only.
- `sendAndConfirmTransaction(...)` now confirms with the durable-nonce strategy whenever `nonceInfo` is set, even if the transaction still carries `recentBlockhash` and `lastValidBlockHeight`. Previously, stale blockheight fields left on a reused `Transaction` could produce a false `TransactionExpiredBlockheightExceededError` after the nonce-backed transaction had already landed.
- Transaction and message internals were normalized around `Uint8Array`, including instruction data, signatures, serialization, and deserialization.
- Deserializing legacy and v0 transactions and messages (`Transaction.from(...)`, `Message.from(...)`, `MessageV0.deserialize(...)`, `VersionedMessage.deserialize(...)`, `VersionedTransaction.deserialize(...)`) and validator info (`ValidatorInfo.fromConfigData(...)`) throws a `SolanaError` with code `SOLANA_ERROR__CODECS__INVALID_BYTE_LENGTH` when a shortvec length prefix is not minimally encoded, such as `[0x81, 0x00]` for a length of 1, matching Agave's `short_vec` decoder. 1.98.4 accepted these encodings.
- Buffer-backed public APIs now accept `Uint8Array`, sliced views, and `Array<number>` more consistently.

### Programs and decoders

- Address Lookup Table, Compute Budget, System, Stake, Vote, ValidatorInfo, and VoteAccount code paths were migrated to codec-backed or generated-client-backed implementations.
- Vote account decoding now covers newer state variants and prior-voter normalization.
- Stake account decoding coverage now includes initialized, delegated, and non-data variants.
- `StakeInstruction.decodeSplit` and `decodeWithdraw` now return `lamports: bigint` (typed as `DecodedSplitStakeInstruction` / `DecodedWithdrawStakeInstruction`) instead of narrowing exact u64 amounts to `number`. Stake builder params (`createAccount`, `createAccountWithSeed`, `split`, `splitWithSeed`, `withdraw`) accept `lamports: number | bigint`.
- Vendored generated program clients now back address-lookup-table, compute-budget, stake, and system support.
- `Connection.getAddressLookupTable(...)` now throws when the fetched account is not owned by the Address Lookup Table program, and `AddressLookupTableAccount.deserialize(...)` rejects data whose discriminator is not the initialized lookup table variant, instead of decoding arbitrary account bytes as a lookup table.

## Tooling And Packaging

- The build moved from Babel to esbuild.
- Git installs now work through `prepack`, with generated `lib/` output included.
- The old `node-fetch` fallback path and fetch fork files were removed.
- `bs58`, BufferLayout, Buffer-centric helpers, and other dead utilities were removed as the runtime moved to codecs and typed arrays.
- ESLint moved to flat config, dependencies were refreshed, and the test-validator flow was updated to Agave v3.

## Upgrade Notes

- Audit all transaction serialization and signature-verification call sites for missing `await`.
- Audit any code that assumes slots, counts, context values, lamports-like fields, or timestamps are `number`; migrated Connection methods may now produce `bigint`.
- If you serialize SDK responses or mocks with `JSON.stringify`, remember that raw `bigint` values throw without a replacer.
- Prefer propagating `bigint` through app state and only converting with `Number(...)` at display or interoperability boundaries, with safe-range checks where precision matters.
- When interoperating with `@solana/kit` or generated program clients, convert with `publicKey.toBase58()` (web3.js → kit) and `new PublicKey(kitAddress)` (kit → web3.js). `.toBase58()` returns Kit's branded `Address` string, which is assignable anywhere a plain `string` is expected.
- Replace `keypair.address.toBytes()`, `keypair.address.equals(...)`, and `keypair.address.toBase58()` with `keypair.publicKey.toBytes()`, `keypair.publicKey.equals(...)`, and `keypair.publicKey.toBase58()`. If you only need the base58 signer address, use `keypair.address` directly.
- Prefer passing Kit-compatible signers directly to transaction signing APIs instead of wrapping them in noop signers solely to satisfy web3.js types.
- Replace any remaining `{publicKey, secretKey}` signer literals with a `Keypair` (e.g. `await Keypair.fromSecretKey(legacySigner.secretKey)`) or another Kit signer. The `Web3Signer` interface and the `MessageSigner` alias are no longer exported.
- Replace any dependency on removed helper APIs such as `PublicKey.unique()`, FeeCalculator-related methods, or BN-era key construction.
- If you depend on Buffer-based decoders, convert at that boundary with `Buffer.from(...)` or a zero-copy aliasing form for hot paths instead of keeping `Buffer` as your internal default.
