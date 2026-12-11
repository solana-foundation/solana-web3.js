#!/usr/bin/env node
// Runs an embedded Surfpool as a drop-in for solana-test-validator: it loads
// the same fixture accounts and serves RPC on 8899 and WebSocket on 8900. The
// SDK binds random ports, so fixed local ports forward to them.
import {readdirSync, readFileSync} from 'node:fs';
import {connect, createServer} from 'node:net';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {Surfnet} from '@solana/surfpool';

const FIXTURE_ACCOUNTS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
);

const surfnet = Surfnet.startWithConfig({
  blockProductionMode: 'clock',
  offline: true,
  slotTimeMs: 400,
});

for (const file of readdirSync(FIXTURE_ACCOUNTS_DIR)) {
  if (!file.endsWith('.json')) continue;
  const {pubkey, account} = JSON.parse(
    readFileSync(join(FIXTURE_ACCOUNTS_DIR, file), 'utf8'),
  );
  surfnet.setAccount(
    pubkey,
    account.lamports,
    Buffer.from(account.data[0], account.data[1]),
    account.owner,
  );
}

function forward(port, target) {
  const {hostname, port: targetPort} = new URL(target);
  return createServer(client => {
    const upstream = connect(Number(targetPort), hostname);
    client.pipe(upstream).pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  }).listen(port, '127.0.0.1');
}

const servers = [forward(8899, surfnet.rpcUrl), forward(8900, surfnet.wsUrl)];

console.log(
  `Started Surfpool (RPC http://127.0.0.1:8899 -> ${surfnet.rpcUrl}, WS ws://127.0.0.1:8900 -> ${surfnet.wsUrl})`,
);

function shutdown() {
  for (const server of servers) server.close();
  surfnet.stop();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
