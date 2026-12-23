# @solana/web3.js

Guidance for AI coding agents working in a project that depends on this package.

> [!WARNING]
> **Experimental: v2 transactions and ML-DSA-44.** This build is under development and will change. Its primary goal is to provide tools for experimenting with v2 transactions and ML-DSA-44 [post-quantum signing](https://solana.com/upgrades/post-quantum-transaction-signing) on [edgenet](https://edgenet.solana.com/). It is versioned `4.0.0-experimental-*`, and the v3 guidance below applies to it.
>
> ```shell
> npm i @solana/web3.js@experimental
> ```
>
> Docs: [what's added and changed](https://github.com/solana-foundation/solana-web3.js/blob/experimental/pq/docs/experimental.md) · [`TransactionV2`](https://github.com/solana-foundation/solana-web3.js/blob/experimental/pq/packages/web3.js-transaction-v2/README.md) · [example](https://github.com/solana-foundation/solana-web3.js/blob/experimental/pq/examples/pq/README.md)

- This is `@solana/web3.js` v3, the current major. It is likely newer than the version in your training data. The exact installed version is in `package.json` next to this file, and its type definitions are in `lib/index.d.ts`.
- Do not downgrade to 1.x to make older code compile. 1.x receives critical fixes only. Fix the code against v3 instead.
- v3 has breaking changes from v1: async `Keypair` and transaction flows, `bigint` amounts, `Uint8Array` instead of `Buffer`, removed APIs, and Solana Kit interop.

## Skills

The skills below ship inside this package, so they match the installed version. Read the relevant one before writing or migrating code.

| Skill | Use when |
| --- | --- |
| [`skills/web3js-v1-to-v3-migration/SKILL.md`](./skills/web3js-v1-to-v3-migration/SKILL.md) | Migrating or fixing code written against v1. |
| [`skills/web3js-v1-to-v3-migration/reference/spl-token.md`](./skills/web3js-v1-to-v3-migration/reference/spl-token.md) | That code also uses `@solana/spl-token`. |

From a consuming project, these paths are under `node_modules/@solana/web3.js/`. In the source repository, `skills/` lives at the repository root and is copied next to this file when the package is packed.
