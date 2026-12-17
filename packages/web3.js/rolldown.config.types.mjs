import {fileURLToPath} from 'node:url';

import {dts} from 'rolldown-plugin-dts';

const experimental = Boolean(process.env.WEB3JS_EXPERIMENTAL);
const index = experimental
  ? './declarations/web3.js/src/index.d.ts'
  : './declarations/index.d.ts';

/** @type {import('rolldown').RolldownOptions} */
const config = {
  input: experimental
    ? {index: './declarations/web3.js/src/experimental.d.ts'}
    : index,
  output: {dir: 'lib', format: 'es'},
  plugins: [
    {
      // Declarations bundled from other packages import this package by name.
      name: 'resolve-self',
      resolveId: {
        order: 'pre',
        handler: id =>
          id === '@solana/web3.js'
            ? fileURLToPath(new URL(index, import.meta.url))
            : null,
      },
    },
    dts({dtsOnly: true}),
  ],
  external: (id, _importer, isResolved) =>
    !isResolved && /^[^./]/.test(id) && id !== '@solana/web3.js',
};

export default config;
