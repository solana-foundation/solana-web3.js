#!/usr/bin/env bash
# Packs this package together with the workspace `@solana/web3.js` and installs both with npm into a
# fresh app. This proves three things at once: that the declared peer ranges resolve the way a
# consumer's `npm install` would, that they resolve against the web3.js in this tree rather than the
# copy already published to the registry, and that the installed web3.js carries its `AGENTS.md` and
# every skill from the repository's `skills/` directory.
set -euo pipefail
cd "$(dirname "$0")/.."
app=$(mktemp -d)
trap 'rm -rf "$app"' EXIT
tarball=$(pnpm pack --pack-destination "$app" | tail -1)
web3js=$(cd ../web3.js && pnpm pack --pack-destination "$app" | tail -1)
cd "$app"
npm init -y >/dev/null
peer() { node -p "require('$OLDPWD/package.json').peerDependencies['$1']"; }
npm install --no-audit --no-fund "$tarball" "$web3js" "@solana/kit@$(peer @solana/kit)" react@19.3.1 react-dom@19.3.1 >/dev/null
node --input-type=module -e "
import { WalletProvider, useWallet, WalletMultiButton } from '@solana/wallet-adapter';
import { createWalletController } from '@solana/wallet-adapter/core';
await import('@solana/kit-plugin-wallet');
if (![WalletProvider, useWallet, WalletMultiButton, createWalletController].every(v => typeof v === 'function')) process.exit(1);
console.log('installed and importable');
"
web3js_dir=node_modules/@solana/web3.js
diff -r "$OLDPWD/../../skills" "$web3js_dir/skills"
for skill in "$web3js_dir"/skills/*/SKILL.md; do
    grep -qF "${skill#"$web3js_dir"/}" "$web3js_dir/AGENTS.md" || { echo "AGENTS.md does not list ${skill#"$web3js_dir"/}" >&2; exit 1; }
done
echo 'agent docs shipped'
