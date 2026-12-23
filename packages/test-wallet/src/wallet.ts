import {
  createSignableMessage,
  generateKeyPairSigner,
  getAddressDecoder,
  getBase16Encoder,
  getBase58Encoder,
  getBase64Decoder,
  getCompiledTransactionMessageDecoder,
  getOffchainMessageV1Encoder,
  getTransactionCodec,
  type KeyPairSigner,
  type Address,
  type TypedSigner,
} from '@solana/kit';
import {createSignInMessageText} from '@solana/wallet-standard-util';

import {createApprovalQueue, type SigningMode} from './approvals.js';

export const TEST_WALLET_FEATURES = [
  'standard:connect',
  'standard:disconnect',
  'standard:events',
  'solana:signMessage',
  'solana:signTransaction',
  'solana:signAndSendTransaction',
  'solana:signIn',
  'solana:signOffchainMessage',
  'solana:typedSigner',
] as const;

export type TestWalletFeature = (typeof TEST_WALLET_FEATURES)[number];

/** Features that only Ed25519 accounts support. */
export const MESSAGE_FEATURES: readonly TestWalletFeature[] = [
  'solana:signMessage',
  'solana:signIn',
  'solana:signOffchainMessage',
];

export interface TestWalletOptions {
  accounts?: number;
  chains?: readonly `solana:${string}`[];
  /** Milliseconds every `auto` approval waits before signing. */
  delay?: number;
  features?: readonly TestWalletFeature[];
  icon?: `data:image/${'gif' | 'png' | 'svg+xml' | 'webp'};base64,${string}`;
  /** `manual` holds every request until it is approved or rejected through `approvals`. */
  mode?: SigningMode;
  name?: string;
  /** JSON-RPC endpoint used by `solana:signAndSendTransaction` to submit. */
  rpcUrl?: string;
  /** Ed25519 or ML-DSA-44 signers. An ML-DSA-44 signer requires `solana:typedSigner` and transaction version `2`. */
  signers?: readonly (KeyPairSigner | TypedSigner)[];
  supportedTransactionVersions?: readonly ('legacy' | 0 | 1 | 2)[];
}

async function signWireTransaction(
  signer: KeyPairSigner | TypedSigner,
  wire: Uint8Array,
): Promise<Uint8Array> {
  const codec = getTransactionCodec();
  const transaction = codec.decode(wire) as Parameters<
    KeyPairSigner['signTransactions']
  >[0][number];
  const [signatures] = await signer.signTransactions([transaction]);
  return new Uint8Array(
    codec.encode({
      ...transaction,
      signatures: {...transaction.signatures, ...signatures},
    }),
  );
}

/** What an approver sees of a transaction: its fee payer and the programs it invokes. */
function summarizeTransaction(wire: Uint8Array) {
  const {messageBytes} = getTransactionCodec().decode(wire);
  const message = getCompiledTransactionMessageDecoder().decode(messageBytes);
  const programIndices =
    message.version === 'legacy' || message.version === 0
      ? message.instructions.map(instruction => instruction.programAddressIndex)
      : message.instructionHeaders.map(header => header.programAccountIndex);
  const programs = [
    ...new Set(programIndices.map(index => message.staticAccounts[index]!)),
  ] as string[];
  return {
    feePayer: message.staticAccounts[0] as string,
    instructions: programIndices.length,
    programs,
    version: message.version,
  };
}

/**
 * A Wallet Standard wallet whose accounts sign for real with Kit signers, so
 * signatures verify and transactions land on a live validator. Every request
 * passes through `approvals`, which signs immediately in `auto` mode and waits
 * for an explicit decision in `manual` mode.
 */
export async function createTestWallet(options: TestWalletOptions = {}) {
  const {
    chains = ['solana:devnet'] as const,
    features = [
      'standard:connect',
      'standard:disconnect',
      'standard:events',
      'solana:signMessage',
      'solana:signTransaction',
    ] as readonly TestWalletFeature[],
    icon = 'data:image/png;base64,',
    name = 'Test wallet',
    rpcUrl,
    supportedTransactionVersions = ['legacy', 0] as const,
  } = options;
  const approvals = createApprovalQueue({
    delay: options.delay,
    mode: options.mode,
  });
  const signers: readonly (KeyPairSigner | TypedSigner)[] =
    options.signers ??
    (await Promise.all(
      Array.from({length: options.accounts ?? 1}, generateKeyPairSigner),
    ));
  const base58 = getBase58Encoder();
  const typedSigners = signers.map(signer =>
    'scheme' in signer
      ? {
          address: signer.address as string,
          bump: signer.bump,
          publicKey: new Uint8Array(signer.publicKey),
          signatureScheme: 'ml-dsa-44' as const,
        }
      : {
          address: signer.address as string,
          publicKey: new Uint8Array(base58.encode(signer.address)),
          signatureScheme: 'ed25519' as const,
        },
  );
  if (typedSigners.some(({signatureScheme}) => signatureScheme !== 'ed25519')) {
    if (!features.includes('solana:typedSigner')) {
      throw new Error(
        'Add `solana:typedSigner` to the features of createTestWallet to use an ML-DSA-44 signer.',
      );
    }
    if (!supportedTransactionVersions.includes(2)) {
      throw new Error(
        'Add `2` to the supportedTransactionVersions of createTestWallet to use an ML-DSA-44 signer.',
      );
    }
  }
  const accounts = typedSigners.map(
    ({address, publicKey, signatureScheme}) => ({
      address,
      chains,
      features: features.filter(
        feature =>
          feature.startsWith('solana:') &&
          (signatureScheme === 'ed25519' ||
            !MESSAGE_FEATURES.includes(feature)),
      ),
      publicKey,
    }),
  );
  function signerFor(address: string): KeyPairSigner | TypedSigner {
    const signer = signers.find(candidate => candidate.address === address);
    if (!signer) throw new Error(`Unknown test wallet account ${address}.`);
    return signer;
  }
  function accountFor(address: string) {
    const account = accounts.find(candidate => candidate.address === address);
    if (!account) throw new Error(`Unknown test wallet account ${address}.`);
    return account;
  }
  function defaultSignInAddress(): string {
    const account = accounts.find(({features}) =>
      features.includes('solana:signIn'),
    );
    if (!account) {
      throw new Error('No test wallet account supports solana:signIn.');
    }
    return account.address;
  }
  async function signBytes(
    signer: KeyPairSigner | TypedSigner,
    bytes: Uint8Array,
  ): Promise<Uint8Array> {
    if ('scheme' in signer) {
      throw new Error(
        `ML-DSA-44 test wallet account ${signer.address} cannot sign messages.`,
      );
    }
    const [signatures] = await signer.signMessages([
      createSignableMessage(bytes),
    ]);
    return new Uint8Array(signatures![signer.address]!);
  }
  // Real wallets expose no accounts until the user approves a connection.
  let connectedAccounts: typeof accounts = [];
  const listeners = new Set<() => void>();
  async function sendSignedTransaction(signed: Uint8Array): Promise<string> {
    if (!rpcUrl) {
      throw new Error(
        'Pass `rpcUrl` to createTestWallet to use solana:signAndSendTransaction.',
      );
    }
    const response = await fetch(rpcUrl, {
      body: JSON.stringify({
        id: 1,
        jsonrpc: '2.0',
        method: 'sendTransaction',
        params: [
          getBase64Decoder().decode(signed),
          {encoding: 'base64', preflightCommitment: 'confirmed'},
        ],
      }),
      headers: {'content-type': 'application/json'},
      method: 'POST',
    });
    const {result, error} = (await response.json()) as {
      error?: {message: string};
      result?: string;
    };
    if (!result) throw new Error(error?.message ?? 'sendTransaction failed.');
    return result;
  }
  const transactionFeatureVersion = supportedTransactionVersions.includes(2)
    ? ('2.0.0' as const)
    : ('1.0.0' as const);
  const allFeatures = {
    'solana:signAndSendTransaction': {
      signAndSendTransaction: async (
        ...requests: readonly {
          account: {address: string};
          transaction: Uint8Array;
        }[]
      ) => {
        const inputs = requests.map(({account, transaction}) => ({
          account: account.address,
          transaction: transaction.slice(),
        }));
        await approvals.request(
          'solana:signAndSendTransaction',
          inputs.map(({account, transaction}) => ({
            account,
            ...summarizeTransaction(transaction),
          })),
        );
        // Every input is signed before any is sent, so that a rejected input
        // leaves nothing submitted.
        const signedTransactions = await Promise.all(
          inputs.map(({account, transaction}) =>
            signWireTransaction(signerFor(account), transaction),
          ),
        );
        return await Promise.all(
          signedTransactions.map(async signed => {
            const signature = await sendSignedTransaction(signed);
            // A v2 transaction is looked up by its ID, padded with 0xff to the
            // length of a signature. The RPC returns the ID as hex.
            if (summarizeTransaction(signed).version === 2) {
              if (!/^[0-9a-f]{64}$/i.test(signature)) {
                throw new Error(
                  `The RPC returned an invalid v2 transaction ID: ${signature}.`,
                );
              }
              const padded = new Uint8Array(64).fill(0xff);
              padded.set(getBase16Encoder().encode(signature));
              return {signature: padded};
            }
            return {signature: new Uint8Array(base58.encode(signature))};
          }),
        );
      },
      supportedTransactionVersions,
      version: transactionFeatureVersion,
    },
    'solana:signIn': {
      signIn: async (
        ...inputs: readonly {
          address?: string;
          domain?: string;
          statement?: string;
          useOffchainMessage?: {messageVersion: 1};
          [field: string]: unknown;
        }[]
      ) => {
        const requests = (inputs.length ? inputs : [{}]).map(input => ({
          ...input,
          address: input.address ?? defaultSignInAddress(),
        }));
        await approvals.request(
          'solana:signIn',
          requests.map(({address, domain, statement}) => ({
            account: address,
            domain: domain ?? window.location.host,
            statement,
          })),
        );
        return await Promise.all(
          requests.map(async ({useOffchainMessage, ...input}) => {
            const account = accountFor(input.address);
            const text = createSignInMessageText({
              ...input,
              address: account.address,
              domain: input.domain ?? window.location.host,
            });
            const signedMessage = useOffchainMessage
              ? new Uint8Array(
                  getOffchainMessageV1Encoder().encode({
                    content: text,
                    requiredSignatories: [
                      {address: account.address as Address},
                    ],
                    version: 1,
                  }),
                )
              : new TextEncoder().encode(text);
            return {
              account,
              signature: await signBytes(
                signerFor(account.address),
                signedMessage,
              ),
              signedMessage,
              ...(useOffchainMessage && {
                signedMessageFormat: {
                  kind: 'offchainMessage' as const,
                  messageVersion: 1 as const,
                },
              }),
            };
          }),
        );
      },
      version: '1.1.0' as const,
    },
    'solana:signMessage': {
      signMessage: async (
        ...requests: readonly {
          account: {address: string};
          message: Uint8Array;
        }[]
      ) => {
        const inputs = requests.map(({account, message}) => ({
          account: account.address,
          message: message.slice(),
        }));
        await approvals.request(
          'solana:signMessage',
          inputs.map(({account, message}) => ({
            account,
            message: new TextDecoder().decode(message),
          })),
        );
        return await Promise.all(
          inputs.map(async ({account, message}) => ({
            signature: await signBytes(signerFor(account), message),
            signedMessage: message,
          })),
        );
      },
      version: '1.0.0' as const,
    },
    'solana:signOffchainMessage': {
      signOffchainMessage: async (
        ...requests: readonly {
          account: {address: string};
          message: string;
          requiredSigners: readonly Uint8Array[];
        }[]
      ) => {
        const inputs = requests.map(({account, message, requiredSigners}) => ({
          account: account.address,
          message,
          requiredSigners: requiredSigners.map(publicKey => publicKey.slice()),
        }));
        await approvals.request(
          'solana:signOffchainMessage',
          inputs.map(({account, message}) => ({account, message})),
        );
        return await Promise.all(
          inputs.map(async ({account, message, requiredSigners}) => {
            const signedOffchainMessage = new Uint8Array(
              getOffchainMessageV1Encoder().encode({
                content: message,
                requiredSignatories: requiredSigners.map(publicKey => ({
                  address: getAddressDecoder().decode(publicKey),
                })),
                version: 1,
              }),
            );
            return {
              signature: await signBytes(
                signerFor(account),
                signedOffchainMessage,
              ),
              signedOffchainMessage,
            };
          }),
        );
      },
      supportedMessageVersions: [1] as const,
      version: '1.0.0' as const,
    },
    'solana:signTransaction': {
      signTransaction: async (
        ...requests: readonly {
          account: {address: string};
          transaction: Uint8Array;
        }[]
      ) => {
        const inputs = requests.map(({account, transaction}) => ({
          account: account.address,
          transaction: transaction.slice(),
        }));
        await approvals.request(
          'solana:signTransaction',
          inputs.map(({account, transaction}) => ({
            account,
            ...summarizeTransaction(transaction),
          })),
        );
        return await Promise.all(
          inputs.map(async ({account, transaction}) => ({
            signedTransaction: await signWireTransaction(
              signerFor(account),
              transaction,
            ),
          })),
        );
      },
      supportedTransactionVersions,
      version: transactionFeatureVersion,
    },
    'solana:typedSigner': {
      getTypedSigner: (address: string) =>
        connectedAccounts.some(account => account.address === address)
          ? typedSigners.find(signer => signer.address === address)
          : undefined,
      supportedSignatureSchemes: [
        ...new Set(typedSigners.map(({signatureScheme}) => signatureScheme)),
      ],
      version: '1.0.0' as const,
    },
    'standard:connect': {
      connect: async ({silent}: {silent?: boolean} = {}) => {
        if (silent && approvals.mode === 'manual') {
          return {accounts: connectedAccounts};
        }
        if (!silent) await approvals.request('standard:connect', []);
        connectedAccounts = accounts;
        return {accounts: connectedAccounts};
      },
      version: '1.0.0' as const,
    },
    'standard:disconnect': {
      disconnect: () => {
        connectedAccounts = [];
        return Promise.resolve();
      },
      version: '1.0.0' as const,
    },
    'standard:events': {
      on: (_event: string, listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      version: '1.0.0' as const,
    },
  };
  const wallet = {
    get accounts() {
      return connectedAccounts;
    },
    chains,
    features: Object.fromEntries(
      features.map(feature => [feature, allFeatures[feature]]),
    ) as Partial<typeof allFeatures>,
    icon,
    name,
    version: '1.0.0' as const,
  };
  return {
    accounts,
    approvals,
    listeners,
    signers,
    wallet,
  };
}
