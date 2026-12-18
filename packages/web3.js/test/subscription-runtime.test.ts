import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import {WebSocketServer, type WebSocket} from 'ws';

import {Connection, PublicKey} from '../src';
import {BASE58_DATA_TOO_LARGE_SENTINEL} from '../src/kit-adapters/account-notifications';
import {sleep} from '../src/utils/sleep';

type SubscribeRequest = Readonly<{id: number; method: string}>;

type SubscriptionServer = Readonly<{
  close(): Promise<void>;
  serverSubscriptionIdsByMethod: Map<string, number>;
  sockets: WebSocket[];
  subscribeParamsByMethod: Map<string, unknown>;
  subscribeRequestsBySocket: Map<WebSocket, number>;
  unsubscribeRequests: string[];
  url: string;
}>;

async function startSubscriptionServer(
  shouldRejectSubscribe: (request: SubscribeRequest) => boolean = () => false,
  listenPort = 0,
): Promise<SubscriptionServer> {
  const server = new WebSocketServer({host: '127.0.0.1', port: listenPort});
  const sockets: WebSocket[] = [];
  const subscribeRequestsBySocket = new Map<WebSocket, number>();
  const serverSubscriptionIdsByMethod = new Map<string, number>();
  const subscribeParamsByMethod = new Map<string, unknown>();
  const unsubscribeRequests: string[] = [];
  let nextServerSubscriptionId = 1;

  server.on('connection', socket => {
    sockets.push(socket);
    subscribeRequestsBySocket.set(socket, 0);
    socket.on('message', rawMessage => {
      const message = JSON.parse(String(rawMessage)) as {
        id?: number;
        method?: string;
        params?: unknown;
      };
      if (message.id === undefined || message.method === undefined) {
        return;
      }
      if (message.method.endsWith('Unsubscribe')) {
        unsubscribeRequests.push(message.method);
        socket.send(
          JSON.stringify({id: message.id, jsonrpc: '2.0', result: true}),
        );
        return;
      }
      if (!message.method.endsWith('Subscribe')) {
        return;
      }
      subscribeRequestsBySocket.set(
        socket,
        (subscribeRequestsBySocket.get(socket) ?? 0) + 1,
      );
      subscribeParamsByMethod.set(message.method, message.params);
      if (shouldRejectSubscribe({id: message.id, method: message.method})) {
        socket.send(
          JSON.stringify({
            error: {code: -32602, message: 'subscription rejected'},
            id: message.id,
            jsonrpc: '2.0',
          }),
        );
        return;
      }
      const serverSubscriptionId = nextServerSubscriptionId++;
      serverSubscriptionIdsByMethod.set(message.method, serverSubscriptionId);
      socket.send(
        JSON.stringify({
          id: message.id,
          jsonrpc: '2.0',
          result: serverSubscriptionId,
        }),
      );
    });
  });

  await new Promise<void>(resolve => server.once('listening', resolve));
  const {port} = server.address() as {port: number};
  return {
    async close() {
      for (const socket of sockets) {
        socket.terminate();
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
    serverSubscriptionIdsByMethod,
    sockets,
    subscribeParamsByMethod,
    subscribeRequestsBySocket,
    unsubscribeRequests,
    url: `ws://127.0.0.1:${port}`,
  };
}

async function waitFor(
  predicate: () => boolean,
  description: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await sleep(10);
  }
}

async function waitForWithoutTimers(
  predicate: () => boolean,
  description: string,
  timeoutMs = 1000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

async function runIoWithoutTimers(durationMs: number): Promise<void> {
  const deadline = Date.now() + durationMs;
  while (Date.now() < deadline) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

const FIRST_LOCAL_SERVER_SUBSCRIPTION_ID = 1;

const UNREACHABLE_WS_ENDPOINT = 'ws://127.0.0.1:1';

function countWsErrorLogs(
  consoleErrorStub: MockInstance<typeof console.error>,
): number {
  return consoleErrorStub.mock.calls.filter(
    ([message]) => typeof message === 'string' && message.includes('ws error:'),
  ).length;
}

function subscribeWithReconnectLoopGuard(
  consoleErrorStub: MockInstance<typeof console.error>,
  wsEndpoint: string,
): Readonly<{connection: Connection; listenerId: number}> {
  const connection = new Connection('http://127.0.0.1:1', {wsEndpoint});
  const listenerId = connection.onAccountChange(PublicKey.default, () => {});
  // A reconnect loop that never yields starves every timer, including the
  // test timeout. Dropping the listener ends the loop so the test fails
  // instead of hanging the run.
  consoleErrorStub.mockImplementation(() => {
    if (countWsErrorLogs(consoleErrorStub) === 10) {
      void connection.removeAccountChangeListener(listenerId);
    }
  });
  return {connection, listenerId};
}

function getSubscriptionRegistry(connection: Connection): {
  hasServerSubscription(serverSubscriptionId: number): boolean;
} {
  return (
    connection as unknown as {
      _subscriptionRegistry: {
        hasServerSubscription(serverSubscriptionId: number): boolean;
      };
    }
  )._subscriptionRegistry;
}

function totalSubscribeRequests(server: SubscriptionServer): number {
  let total = 0;
  for (const count of server.subscribeRequestsBySocket.values()) {
    total += count;
  }
  return total;
}

function sendSlotNotification(server: SubscriptionServer, slot: number) {
  server.sockets[0].send(
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'slotNotification',
      params: {
        result: {parent: slot - 1, root: 0, slot},
        subscription: server.serverSubscriptionIdsByMethod.get('slotSubscribe'),
      },
    }),
  );
}

describe('KitSubscriptionRuntime', () => {
  let consoleErrorStub: MockInstance<typeof console.error>;
  let server: SubscriptionServer | undefined;

  beforeEach(() => {
    consoleErrorStub = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await sleep(50);
    consoleErrorStub.mockRestore();
  });

  function createConnection(
    channelConfig?: Readonly<{maxSubscriptionsPerChannel: number}>,
  ): Connection {
    return new Connection('http://127.0.0.1:1', {
      subscriptions: channelConfig ? {channelConfig} : undefined,
      wsEndpoint: server!.url,
    });
  }

  it('serves stable and unstable subscriptions over a single websocket', async () => {
    server = await startSubscriptionServer();
    const connection = createConnection();

    const slotListenerId = connection.onSlotChange(() => {});
    const slotUpdateListenerId = connection.onSlotUpdate(() => {});
    try {
      await Promise.all([
        connection.awaitSubscriptionReady(slotListenerId),
        connection.awaitSubscriptionReady(slotUpdateListenerId),
      ]);

      expect(server.sockets).to.have.lengthOf(1);
      expect(totalSubscribeRequests(server)).to.eq(2);
    } finally {
      await connection.removeSlotChangeListener(slotListenerId);
      await connection.removeSlotUpdateListener(slotUpdateListenerId);
    }
  });

  it('shards subscriptions across websockets at the Kit default per-channel limit', async () => {
    server = await startSubscriptionServer();
    const connection = createConnection();
    const subscriptionCount = 101;

    const listenerIds = Array.from({length: subscriptionCount}, (_, index) =>
      connection.onAccountChange(
        new PublicKey(new Uint8Array(32).fill(index + 1)),
        () => {},
      ),
    );
    try {
      await waitFor(
        () => totalSubscribeRequests(server!) === subscriptionCount,
        'every account subscription to be requested',
      );

      expect(server.sockets).to.have.lengthOf(2);
      for (const count of server.subscribeRequestsBySocket.values()) {
        expect(count).to.be.at.most(100);
      }
    } finally {
      await Promise.all(
        listenerIds.map(listenerId =>
          connection.removeAccountChangeListener(listenerId),
        ),
      );
    }
  });

  it('honors an explicit maxSubscriptionsPerChannel', async () => {
    server = await startSubscriptionServer();
    const connection = createConnection({maxSubscriptionsPerChannel: 2});

    const listenerIds = [1, 2, 3, 4].map(seed =>
      connection.onAccountChange(
        new PublicKey(new Uint8Array(32).fill(seed)),
        () => {},
      ),
    );
    try {
      await waitFor(
        () => totalSubscribeRequests(server!) === listenerIds.length,
        'every account subscription to be requested',
      );

      for (const count of server.subscribeRequestsBySocket.values()) {
        expect(count).to.be.at.most(2);
      }
    } finally {
      await Promise.all(
        listenerIds.map(listenerId =>
          connection.removeAccountChangeListener(listenerId),
        ),
      );
    }
  });

  it('retries the subscribe request after a rejected open once a listener is re-added', async () => {
    let subscribeAttempts = 0;
    server = await startSubscriptionServer(() => ++subscribeAttempts === 1);
    const connection = createConnection();

    const firstListenerId = connection.onAccountChange(
      PublicKey.default,
      () => {},
    );
    try {
      await connection.awaitSubscriptionReady(firstListenerId);
      expect.fail('Expected the first subscription to fail to establish.');
    } catch (error) {
      expect((error as Error).message).to.match(/failed to establish/);
    }
    await connection.removeAccountChangeListener(firstListenerId);

    const secondListenerId = connection.onAccountChange(
      PublicKey.default,
      () => {},
    );
    try {
      await connection.awaitSubscriptionReady(secondListenerId);
      expect(subscribeAttempts).to.eq(2);
    } finally {
      await connection.removeAccountChangeListener(secondListenerId);
    }
  });

  it('keeps the channel and co-resident subscriptions alive when a notification cannot be decoded', async () => {
    server = await startSubscriptionServer();
    const connection = createConnection();
    const accountLamports: bigint[] = [];
    let slotNotifications = 0;

    const accountListenerId = connection.onAccountChange(
      PublicKey.default,
      accountInfo => {
        accountLamports.push(accountInfo.lamports);
      },
      {encoding: 'base58'},
    );
    const slotListenerId = connection.onSlotChange(() => {
      slotNotifications += 1;
    });
    try {
      await Promise.all([
        connection.awaitSubscriptionReady(accountListenerId),
        connection.awaitSubscriptionReady(slotListenerId),
      ]);
      const [socket] = server.sockets;
      const accountSubscriptionId =
        server.serverSubscriptionIdsByMethod.get('accountSubscribe')!;
      const slotSubscriptionId =
        server.serverSubscriptionIdsByMethod.get('slotSubscribe')!;
      const sendAccountNotification = (
        slot: number,
        lamports: number,
        data: string,
      ) => {
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'accountNotification',
            params: {
              result: {
                context: {slot},
                value: {
                  data: [data, 'base58'],
                  executable: false,
                  lamports,
                  owner: PublicKey.default.toBase58(),
                  rentEpoch: 0,
                  space: 3,
                },
              },
              subscription: accountSubscriptionId,
            },
          }),
        );
      };

      sendAccountNotification(1, 123, '3MN');
      await waitFor(
        () => accountLamports.length === 1,
        'the first account notification',
      );

      sendAccountNotification(2, 999, BASE58_DATA_TOO_LARGE_SENTINEL);
      await waitFor(
        () => consoleErrorStub.mock.calls.length > 0,
        'the undecodable notification to be logged',
      );
      expect(consoleErrorStub).toHaveBeenCalledWith(
        expect.stringContaining(
          'Subscription notification could not be dispatched',
        ),
        expect.anything(),
        expect.anything(),
      );

      socket.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'slotNotification',
          params: {
            result: {parent: 0, root: 0, slot: 3},
            subscription: slotSubscriptionId,
          },
        }),
      );
      sendAccountNotification(4, 456, '3MN');
      await waitFor(
        () => accountLamports.length === 2 && slotNotifications === 1,
        'notifications after the undecodable one',
      );

      expect(accountLamports).to.eql([123n, 456n]);
      expect(server.sockets).to.have.lengthOf(1);
      expect(totalSubscribeRequests(server)).to.eq(2);
    } finally {
      await connection.removeAccountChangeListener(accountListenerId);
      await connection.removeSlotChangeListener(slotListenerId);
    }
  });

  it('does not log when the server closes the socket during the idle-close window', async () => {
    server = await startSubscriptionServer();
    const connection = createConnection();

    const listenerId = connection.onSlotChange(() => {});
    await connection.awaitSubscriptionReady(listenerId);
    await connection.removeSlotChangeListener(listenerId);
    expect(connection._subscriptionChannel).not.to.be.null;

    for (const socket of server.sockets) {
      socket.terminate();
    }
    await waitFor(
      () => connection._subscriptionChannel === null,
      'the channel to disconnect',
    );

    expect(
      consoleErrorStub.mock.calls.map(([message]) => message),
    ).not.toContainEqual(expect.stringContaining('ws error:'));
  });

  it('logs when the server closes the socket under a live subscription', async () => {
    server = await startSubscriptionServer();
    const connection = createConnection();

    const listenerId = connection.onSlotChange(() => {});
    try {
      await connection.awaitSubscriptionReady(listenerId);

      for (const socket of server.sockets) {
        socket.terminate();
      }
      await waitFor(
        () =>
          consoleErrorStub.mock.calls.some(
            ([message]) =>
              typeof message === 'string' && message.includes('ws error:'),
          ),
        'the dropped subscription to be logged',
      );
    } finally {
      await connection.removeSlotChangeListener(listenerId);
    }
  });

  it('keeps the event loop responsive while the websocket endpoint is unreachable', async () => {
    const {connection, listenerId} = subscribeWithReconnectLoopGuard(
      consoleErrorStub,
      UNREACHABLE_WS_ENDPOINT,
    );
    try {
      await sleep(250);

      expect(countWsErrorLogs(consoleErrorStub)).to.eq(1);
    } finally {
      await connection.removeAccountChangeListener(listenerId);
    }
  });

  it('backs off reconnects to an unreachable endpoint up to a 30 second cap', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    const {connection, listenerId} = subscribeWithReconnectLoopGuard(
      consoleErrorStub,
      UNREACHABLE_WS_ENDPOINT,
    );
    try {
      await waitForWithoutTimers(
        () => countWsErrorLogs(consoleErrorStub) > 0,
        'the first connection attempt to fail',
      );
      expect(countWsErrorLogs(consoleErrorStub)).to.eq(1);

      const expectedDelaysMs = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
      for (const [index, delayMs] of expectedDelaysMs.entries()) {
        vi.advanceTimersByTime(delayMs - 1);
        await runIoWithoutTimers(20);
        expect(countWsErrorLogs(consoleErrorStub)).to.eq(index + 1);
        vi.advanceTimersByTime(1);
        await waitForWithoutTimers(
          () => countWsErrorLogs(consoleErrorStub) === index + 2,
          `reconnect attempt ${index + 1} to fail`,
        );
      }
    } finally {
      await connection.removeAccountChangeListener(listenerId);
      vi.useRealTimers();
    }
  });

  it('shares one pending reconnect across listeners and clears the backoff when the last listener is removed', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    const {connection, listenerId} = subscribeWithReconnectLoopGuard(
      consoleErrorStub,
      UNREACHABLE_WS_ENDPOINT,
    );
    let nextListenerId: number | undefined;
    try {
      await waitForWithoutTimers(
        () => countWsErrorLogs(consoleErrorStub) > 0,
        'the first connection attempt to fail',
      );
      expect(countWsErrorLogs(consoleErrorStub)).to.eq(1);
      const timerCountWhileBackingOff = vi.getTimerCount();

      const secondListenerId = connection.onAccountChange(
        new PublicKey(new Uint8Array(32).fill(1)),
        () => {},
      );
      expect(vi.getTimerCount()).to.eq(timerCountWhileBackingOff);

      await connection.removeAccountChangeListener(secondListenerId);
      await connection.removeAccountChangeListener(listenerId);
      expect(vi.getTimerCount()).to.eq(timerCountWhileBackingOff - 1);

      nextListenerId = connection.onAccountChange(PublicKey.default, () => {});
      await waitForWithoutTimers(
        () => countWsErrorLogs(consoleErrorStub) === 2,
        'a connection attempt that skips the backoff',
      );
    } finally {
      if (nextListenerId !== undefined) {
        await connection.removeAccountChangeListener(nextListenerId);
      }
      vi.useRealTimers();
    }
  });

  it('resets the reconnect backoff once a connection succeeds', async () => {
    const offlineServer = await startSubscriptionServer();
    await offlineServer.close();
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    const {connection, listenerId} = subscribeWithReconnectLoopGuard(
      consoleErrorStub,
      offlineServer.url,
    );
    try {
      await waitForWithoutTimers(
        () => countWsErrorLogs(consoleErrorStub) > 0,
        'the first connection attempt to fail',
      );
      expect(countWsErrorLogs(consoleErrorStub)).to.eq(1);
      vi.advanceTimersByTime(1_000);
      await waitForWithoutTimers(
        () => countWsErrorLogs(consoleErrorStub) === 2,
        'the first reconnect attempt to fail',
      );
      server = await startSubscriptionServer(
        undefined,
        Number(new URL(offlineServer.url).port),
      );
      vi.advanceTimersByTime(2_000);
      await waitForWithoutTimers(
        () => totalSubscribeRequests(server!) === 1,
        'the subscription to reopen',
      );

      for (const socket of server.sockets) {
        socket.terminate();
      }
      await waitForWithoutTimers(
        () => countWsErrorLogs(consoleErrorStub) === 3,
        'the dropped connection to be logged',
      );
      vi.advanceTimersByTime(999);
      await runIoWithoutTimers(20);
      expect(server.sockets).to.have.lengthOf(1);
      vi.advanceTimersByTime(1);

      await waitForWithoutTimers(
        () => server!.sockets.length === 2,
        'the reconnect after the base delay',
      );
    } finally {
      await connection.removeAccountChangeListener(listenerId);
      vi.useRealTimers();
    }
  });

  it('releases the local server subscription handle when the open is rejected', async () => {
    server = await startSubscriptionServer(() => true);
    const connection = createConnection();

    const listenerId = connection.onAccountChange(PublicKey.default, () => {});
    try {
      await connection.awaitSubscriptionReady(listenerId);
      expect.fail('Expected the subscription to fail to establish.');
    } catch (error) {
      expect((error as Error).message).to.match(/failed to establish/);
    }

    expect(
      getSubscriptionRegistry(connection).hasServerSubscription(
        FIRST_LOCAL_SERVER_SUBSCRIPTION_ID,
      ),
    ).to.be.false;
    await connection.removeAccountChangeListener(listenerId);
  });

  [
    'w2Zeq8YkpyB463DttvfzARD7k9ZxGEwbsEw4boEK7jDp3pfoxZbTdLFSsEPhzXhpCcjGi2kHtHFobgX49MMhbWt',
    'd161d71145abeec5ef15abcf0459cec60a27321e2f0ac0ef7ace5254f5944476',
  ].forEach(signature => {
    it(`sends \`${signature}\` unchanged in a signature subscription`, async () => {
      server = await startSubscriptionServer();
      const connection = createConnection();

      const listenerId = connection.onSignature(signature, () => {});
      try {
        await connection.awaitSubscriptionReady(listenerId);

        expect(server.subscribeParamsByMethod.get('signatureSubscribe')).to.eql(
          [signature, {commitment: 'confirmed'}],
        );
      } finally {
        await connection.removeSignatureListener(listenerId);
      }
    });
  });

  it('does not send a signature subscription for a malformed transaction ID', async () => {
    server = await startSubscriptionServer();
    const connection = createConnection();

    const listenerId = connection.onSignature(
      'D161D71145ABEEC5EF15ABCF0459CEC60A27321E2F0AC0EF7ACE5254F5944476',
      () => {},
    );
    try {
      const ready = connection.awaitSubscriptionReady(listenerId);

      await expect(ready).rejects.toThrow(/failed to establish/);
      expect(server.subscribeParamsByMethod.has('signatureSubscribe')).to.be
        .false;
    } finally {
      await connection.removeSignatureListener(listenerId);
    }
  });

  it('keeps a Kit slot subscription alive after the last Connection slot listener is removed and the idle-close delay passes', async () => {
    server = await startSubscriptionServer();
    const connection = createConnection();
    const connectionCallback = vi.fn();
    const listenerId = connection.onSlotChange(connectionCallback);
    await connection.awaitSubscriptionReady(listenerId);
    const kitAbortController = new AbortController();
    try {
      const kitNotifications = (
        await connection.rpcSubscriptions
          .slotNotifications()
          .subscribe({abortSignal: kitAbortController.signal})
      )[Symbol.asyncIterator]();

      await connection.removeSlotChangeListener(listenerId);
      await waitFor(
        () => connection._subscriptionChannel === null,
        'the Connection to idle-close its channel',
      );
      expect(server.sockets).to.have.lengthOf(1);
      const nextKitNotification = kitNotifications.next();
      sendSlotNotification(server, 101);
      const {value} = await nextKitNotification;

      expect(value?.slot).to.eq(101n);
      expect(connectionCallback).not.toHaveBeenCalled();
      expect(totalSubscribeRequests(server)).to.eq(1);
      expect(server.unsubscribeRequests).to.be.empty;
    } finally {
      kitAbortController.abort();
    }
  });

  it('keeps a Connection slot listener alive after a Kit slot subscription on the same socket is aborted', async () => {
    server = await startSubscriptionServer();
    const connection = createConnection();
    const kitAbortController = new AbortController();
    await connection.rpcSubscriptions
      .slotNotifications()
      .subscribe({abortSignal: kitAbortController.signal});
    const connectionCallback = vi.fn();
    const listenerId = connection.onSlotChange(connectionCallback);
    try {
      await connection.awaitSubscriptionReady(listenerId);

      kitAbortController.abort();
      await sleep(100);
      expect(server.sockets).to.have.lengthOf(1);
      sendSlotNotification(server, 100);
      await waitFor(
        () => connectionCallback.mock.calls.length > 0,
        'the Connection slot notification',
      );

      expect(connectionCallback.mock.calls[0][0].slot).to.eq(100n);
      expect(totalSubscribeRequests(server)).to.eq(1);
      expect(server.unsubscribeRequests).to.be.empty;
    } finally {
      await connection.removeSlotChangeListener(listenerId);
    }
  });
});
