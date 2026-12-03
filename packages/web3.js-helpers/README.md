# `@solana/web3.js-helpers`

Helper functions for [`@solana/web3.js`](https://github.com/solana-foundation/solana-web3.js) v3 applications. This package is the successor to [`@solana-developers/helpers`](https://github.com/solana-developers/helpers) and is not yet published.

## Installation

Once published:

```shell
npm install @solana/web3.js-helpers @solana/web3.js
```

The package is ESM and requires Node `^22.22.2 || ^24.15.0 || >=26.0.0`.

## Usage

```ts
import {getExplorerLink} from '@solana/web3.js-helpers';

getExplorerLink('tx', signature, 'devnet');
// https://explorer.solana.com/tx/<signature>?cluster=devnet
```
