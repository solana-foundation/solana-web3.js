# @solana/web3.js

Guidance for AI coding agents working in a project that depends on this package.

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
