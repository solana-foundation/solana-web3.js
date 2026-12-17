# `@solana/web3.js-signature-schemes`

Experimental signature schemes for [`@solana/web3.js`](https://github.com/solana-foundation/solana-web3.js) v3, for trying post-quantum signing before Solana settles how those signatures travel on chain. This package is private and not published.

The post-quantum algorithms come from [`@noble/post-quantum`](https://github.com/paulmillr/noble-post-quantum). This package only puts them behind one interface.

## Status

Everything here may change or be removed. Solana Kit is the likely long-term home for scheme-agnostic signing.

How post-quantum signatures travel on chain is not settled. SIMD-0759 (status Idea) proposes v2 transactions that carry ML-DSA-44 typed signatures; [`@solana/web3.js-transaction-v2`](../web3.js-transaction-v2/README.md) implements it on top of `ML_DSA_44`. This package stops at bytes:

- A scheme generates key pairs, signs raw message bytes, and verifies.
- Its interface takes and returns bytes, never a `Keypair`, `Transaction`, address or Kit signer.
- How a signature reaches a program (instruction data, account data, a future transaction field) is the caller's choice.

## Usage

```ts
import {FALCON_512} from '@solana/web3.js-signature-schemes';

const {publicKey, secretKey} = await FALCON_512.generateKeyPair();
const message = new TextEncoder().encode('hello');

const signature = await FALCON_512.sign(message, secretKey);
const valid = await FALCON_512.verify(signature, message, publicKey);
```

## Experimental build of `@solana/web3.js`

Building `@solana/web3.js` with `WEB3JS_EXPERIMENTAL=1` set bundles this package, with `@noble/post-quantum`, into its entry point. That build exports everything here from the root alongside the regular API:

```ts
import {Keypair, ML_DSA_44} from '@solana/web3.js';
```

Without the variable, `@solana/web3.js` builds without any of this package.

## Schemes

| Export              | Standard       | Family         | Seed | Public key | Secret key | Signature |
| ------------------- | -------------- | -------------- | ---- | ---------- | ---------- | --------- |
| `ED25519`           | RFC 8032       | Elliptic curve | 32   | 32         | 64         | 64        |
| `FALCON_512`        | Falcon round 3 | Lattice        | 48   | 897        | 1,281      | 666       |
| `ML_DSA_44`         | FIPS 204       | Lattice        | 32   | 1,312      | 2,560      | 2,420     |
| `SLH_DSA_SHA2_128S` | FIPS 205       | Hash           | 48   | 32         | 64         | 7,856     |
| `SLH_DSA_SHA2_128F` | FIPS 205       | Hash           | 48   | 32         | 64         | 17,088    |

Lengths are in bytes.

- `ED25519` wraps `Keypair` and `PublicKey` from `@solana/web3.js` and uses the same 64-byte secret key as `Keypair.secretKey`.
- `FALCON_512` is Falcon as submitted to NIST round 3, with the padded signature encoding, which is always 666 bytes. It is not FN-DSA (FIPS 206), which is not final and is expected to be incompatible.
- `ML_DSA_44` and both SLH-DSA schemes use the pure (non-prehash) variant with an empty context string.
- The post-quantum schemes mix fresh randomness into every signature, so two signatures of one message differ.
- A Falcon-512 public key and signature together are 1,563 bytes and an ML-DSA-44 pair is 3,732 bytes. Both fit in the instruction data of a 4,096-byte v1 transaction but not a legacy or v0 one. An SLH-DSA signature fits in neither.
- On a server-class CPU under Node.js, Falcon-512 and ML-DSA-44 sign in a few milliseconds, SLH-DSA-SHA2-128f in about 50 ms, and SLH-DSA-SHA2-128s in about a second. Falcon-512 and SLH-DSA-SHA2-128s take about 100 ms to generate a key pair.

## The interface

```ts
interface SignatureScheme {
  readonly name: string;
  readonly seedLength: number;
  readonly publicKeyLength: number;
  readonly secretKeyLength: number;
  readonly signatureLength: number;
  generateKeyPair(seed?: Uint8Array): Promise<SignatureSchemeKeyPair>;
  sign(message: Uint8Array, secretKey: Uint8Array): Promise<Uint8Array>;
  verify(
    signature: Uint8Array,
    message: Uint8Array,
    publicKey: Uint8Array,
  ): Promise<boolean>;
}
```

- All four lengths are exact.
- `generateKeyPair(seed)` is deterministic. Without a seed it draws one from `crypto.getRandomValues`.
- `sign` throws on a secret key of the wrong length. A key of the right length that is malformed or inconsistent either throws or yields a signature that does not verify, depending on the scheme.
- `verify` resolves `false` for anything that is not a valid signature, including inputs of the wrong length.

## Adding a scheme

1. Export a constant from `src/post-quantum.ts` built with `fromNoble(name, signer, lengths)`. For an algorithm that comes from elsewhere, build it with `createSignatureScheme({...})` from `src/scheme.ts` in a new file and re-export that file from `src/index.ts`.
2. Call `describeSignatureSchemeConformance(scheme)` for it in `src/__tests__/schemes-test.ts`.
3. Add a row to the table above.

## Out of scope

- **One-time and stateful schemes** (Winternitz, XMSS). Their secret key changes with every signature and reuse is catastrophic, so they need a signer that owns persistent state rather than `sign(message, secretKey)`.
- **Context strings and prehash variants.** The schemes fix the context to empty until the protocol says what it should be.
- **Transactions, addresses and Kit signers.** These depend on a protocol's wire format, such as SIMD-0759 in `@solana/web3.js-transaction-v2`.
