import {runInNewContext} from 'node:vm';

import {ml_dsa44} from '@noble/post-quantum/ml-dsa.js';
import {
  createKeyPairSignerFromPrivateKeyBytes,
  getAddressDecoder,
  getBase16Encoder,
  getOffchainMessageV1Encoder,
  signBytes,
  type Address,
} from '@solana/kit';
import {describe, expect, it} from 'vitest';

import {
  verifySignOffchainMessage,
  type SolanaSignOffchainMessageInput,
  type SolanaSignOffchainMessageOutput,
  type SolanaTypedSigner,
} from '../core.js';
import vectors from './offchain-message-v2.json';

const hex = (value: string) => new Uint8Array(getBase16Encoder().encode(value));
const utf8 = (value: string) => new TextEncoder().encode(value);

function flip(bytes: Uint8Array, index: number) {
  const copy = bytes.slice();
  copy[index]! ^= 1;
  return copy;
}

const ed = vectors.signers[0]!;
const ml = vectors.signers[1]!;
const edKey = hex(ed.addressBytes);
const mlContext = hex(ml.addressBytes);
const {keyPair} = await createKeyPairSignerFromPrivateKeyBytes(hex(ed.seed));
const {secretKey} = ml_dsa44.keygen(hex(ml.keyGenerationSeed!));

const edAccount = {
  address: ed.address,
  chains: [],
  features: [],
  publicKey: edKey,
};
const edTypedAccount = {
  ...edAccount,
  features: ['solana:typedSigner' as const],
};
const edTypedSigner: SolanaTypedSigner = {
  address: ed.address,
  publicKey: edKey,
  signatureScheme: 'ed25519',
};
const mlAccount = {
  address: ml.address,
  chains: [],
  features: ['solana:typedSigner' as const],
  publicKey: hex(ml.publicKey),
};
const mlTypedSigner = {
  address: ml.address,
  bump: ml.bump!,
  publicKey: hex(ml.publicKey),
  signatureScheme: 'ml-dsa-44' as const,
};

function offchainMessage(
  version: number,
  signers: readonly Uint8Array[],
  content: string,
) {
  return new Uint8Array([
    0xff,
    ...utf8('solana offchain'),
    version,
    signers.length,
    ...signers.flatMap(signer => [...signer]),
    ...utf8(content),
  ]);
}

async function edSign(bytes: Uint8Array) {
  return {
    signature: new Uint8Array(await signBytes(keyPair.privateKey, bytes)),
    signatureType: 'ed25519' as const,
    signedOffchainMessage: bytes,
  };
}

function mlSign(bytes: Uint8Array, context = mlContext) {
  return {
    signature: ml_dsa44.sign(bytes, secretKey, {context}),
    signatureType: 'ml-dsa-44' as const,
    signedOffchainMessage: bytes,
  };
}

const edInput: SolanaSignOffchainMessageInput = {
  account: edAccount,
  message: 'Hi',
  messageVersion: 2,
  requiredSigners: [edKey],
};
const edMessage = offchainMessage(2, [edKey], 'Hi');
const edOutput = await edSign(edMessage);
const mlInput: SolanaSignOffchainMessageInput = {
  account: mlAccount,
  message: 'Hi',
  messageVersion: 2,
  requiredSigners: [mlContext],
};
const mlMessage = offchainMessage(2, [mlContext], 'Hi');
const mlOutput = mlSign(mlMessage);

const vectorCases = vectors.messages.flatMap(vector =>
  vector.signatures.map(entry => ({
    entry,
    signers: vector.signerAddresses.length,
    vector,
  })),
);

describe('verifySignOffchainMessage()', () => {
  it.each(vectorCases)(
    'verifies the $entry.scheme vector of a message with $signers signer(s)',
    async ({entry, vector}) => {
      const isEd = entry.scheme === 'ed25519';
      const typedSigner = isEd ? undefined : mlTypedSigner;
      const requiredSigners = vector.signerAddresses.map(hex).reverse();
      const input: SolanaSignOffchainMessageInput = {
        account: isEd ? edAccount : mlAccount,
        message: vector.content,
        messageVersion: 2,
        requiredSigners,
      };
      const output: SolanaSignOffchainMessageOutput = {
        signature: hex(entry.signature),
        signatureType: isEd ? 'ed25519' : 'ml-dsa-44',
        signedOffchainMessage: hex(vector.message),
      };
      const verify = (
        changedInput: Partial<SolanaSignOffchainMessageInput> = {},
        changedOutput: Partial<SolanaSignOffchainMessageOutput> = {},
      ) =>
        verifySignOffchainMessage(
          {...input, ...changedInput},
          {...output, ...changedOutput},
          typedSigner,
        );
      const signature = hex(entry.signature);
      const message = hex(vector.message);

      await expect(verify()).resolves.toBe(true);
      expect(requiredSigners).toEqual(
        vector.signerAddresses.map(hex).reverse(),
      );
      await expect(verify({}, {signature: flip(signature, 0)})).resolves.toBe(
        false,
      );
      // The request matches the changed bytes, so only the signature can reject them.
      await expect(
        verify(
          {message: 'Hello, world '},
          {signedOffchainMessage: flip(message, message.length - 1)},
        ),
      ).resolves.toBe(false);
      await expect(verify({message: 'other'})).resolves.toBe(false);
      await expect(
        verify({requiredSigners: [...requiredSigners, new Uint8Array(32)]}),
      ).resolves.toBe(false);
      await expect(
        verify({account: isEd ? mlAccount : edAccount}),
      ).resolves.toBe(false);
      await expect(verify({}, {signatureType: undefined})).resolves.toBe(false);
      await expect(verify({}, {signature: signature.slice(1)})).resolves.toBe(
        false,
      );
      await expect(
        verify({}, {signature: new Uint8Array([...signature, 0])}),
      ).resolves.toBe(false);
    },
  );

  it('verifies a version 1 Ed25519 message with or without a signature type', async () => {
    const signed = new Uint8Array(
      getOffchainMessageV1Encoder().encode({
        content: 'Hi',
        requiredSignatories: [{address: ed.address as Address}],
        version: 1,
      }),
    );
    const input = {...edInput, messageVersion: 1} as const;
    const output = await edSign(signed);
    await expect(verifySignOffchainMessage(input, output)).resolves.toBe(true);
    await expect(
      verifySignOffchainMessage(input, {...output, signatureType: undefined}),
    ).resolves.toBe(true);
    await expect(verifySignOffchainMessage(edInput, output)).resolves.toBe(
      false,
    );
  });

  it('binds the message to its exact UTF-8 bytes', async () => {
    const message = '\ufeffcafe\u0301\u{1f98a}';
    const output = await edSign(offchainMessage(2, [edKey], message));
    await expect(
      verifySignOffchainMessage({...edInput, message}, output),
    ).resolves.toBe(true);
    await expect(
      verifySignOffchainMessage(
        {...edInput, message: message.normalize()},
        output,
      ),
    ).resolves.toBe(false);
  });

  it.each([
    ['a changed signing domain', flip(edMessage, 0)],
    ['version 1 for a version 2 request', offchainMessage(1, [edKey], 'Hi')],
    ['a wrong signer count', flip(edMessage, 17)],
    ['a trailing byte', new Uint8Array([...edMessage, 0])],
    ['no preamble', utf8('Hi')],
  ])('rejects a signed message with %s', async (_, signed) => {
    await expect(
      verifySignOffchainMessage(edInput, await edSign(signed)),
    ).resolves.toBe(false);
  });

  it('rejects an unsupported message version', async () => {
    await expect(
      verifySignOffchainMessage(
        {...edInput, messageVersion: 3 as 2},
        await edSign(offchainMessage(3, [edKey], 'Hi')),
      ),
    ).resolves.toBe(false);
  });

  it.each([
    ['no signers', [], []],
    ['the account missing', [mlContext], [mlContext]],
    ['duplicated signers', [edKey, edKey], [edKey, edKey]],
    ['signers out of order', [mlContext, edKey], [mlContext, edKey]],
    ['a signer of 31 bytes', [edKey, mlContext.slice(1)], [edKey]],
    ['256 signers', Array<Uint8Array>(256).fill(edKey), [edKey]],
  ])(
    'rejects %s even with a valid signature',
    async (_, requiredSigners, signedSigners) => {
      await expect(
        verifySignOffchainMessage(
          {...edInput, requiredSigners},
          await edSign(offchainMessage(2, signedSigners, 'Hi')),
        ),
      ).resolves.toBe(false);
    },
  );

  it('rejects empty version 2 text even with a valid signature', async () => {
    await expect(
      verifySignOffchainMessage(
        {...edInput, message: ''},
        await edSign(offchainMessage(2, [edKey], '')),
      ),
    ).resolves.toBe(false);
  });

  // The signed bytes hold U+FFFD in place of the unpaired surrogate.
  it.each([
    [1, 'pay \ud800'],
    [2, 'pay \ud800'],
    [2, 'a\udfff'],
  ] as const)(
    'rejects an unpaired surrogate in the version %i text %j',
    async (messageVersion, message) => {
      await expect(
        verifySignOffchainMessage(
          {...edInput, message, messageVersion},
          await edSign(offchainMessage(messageVersion, [edKey], message)),
        ),
      ).resolves.toBe(false);
    },
  );

  it('rejects a signature type that is not the scheme of the account', async () => {
    await expect(
      verifySignOffchainMessage(edInput, {
        ...edOutput,
        signatureType: 'ml-dsa-44',
      }),
    ).resolves.toBe(false);
    await expect(
      verifySignOffchainMessage(
        mlInput,
        {...mlOutput, signatureType: 'ed25519'},
        mlTypedSigner,
      ),
    ).resolves.toBe(false);
    await expect(
      verifySignOffchainMessage(
        {...edInput, account: edTypedAccount},
        edOutput,
        {...edTypedSigner, bump: 254, signatureScheme: 'ml-dsa-44'},
      ),
    ).resolves.toBe(false);
  });

  it('checks the account against its typed signer', async () => {
    const input = {...edInput, account: edTypedAccount};
    await expect(
      verifySignOffchainMessage(input, edOutput, edTypedSigner),
    ).resolves.toBe(true);
    await expect(verifySignOffchainMessage(input, edOutput)).resolves.toBe(
      false,
    );
    await expect(
      verifySignOffchainMessage(edInput, edOutput, edTypedSigner),
    ).resolves.toBe(false);
    for (const [edChange, mlChange] of [
      [{address: ml.address}, {address: ed.address}],
      [{publicKey: new Uint8Array(32)}, {publicKey: new Uint8Array(1312)}],
    ]) {
      await expect(
        verifySignOffchainMessage(input, edOutput, {
          ...edTypedSigner,
          ...edChange,
        }),
      ).resolves.toBe(false);
      await expect(
        verifySignOffchainMessage(mlInput, mlOutput, {
          ...mlTypedSigner,
          ...mlChange,
        }),
      ).resolves.toBe(false);
    }
    await expect(verifySignOffchainMessage(mlInput, mlOutput)).resolves.toBe(
      false,
    );
    await expect(
      verifySignOffchainMessage(
        {...mlInput, account: {...mlAccount, features: []}},
        mlOutput,
        mlTypedSigner,
      ),
    ).resolves.toBe(false);
  });

  it('rejects an Ed25519 account whose public key does not encode to its address', async () => {
    await expect(
      verifySignOffchainMessage(
        {...edInput, account: {...edAccount, publicKey: mlContext}},
        edOutput,
      ),
    ).resolves.toBe(false);
  });

  it('rejects an Ed25519 public key longer than 32 bytes', async () => {
    const publicKey = new Uint8Array([...edKey, 0]);
    await expect(
      verifySignOffchainMessage(
        {...edInput, account: {...edAccount, publicKey}},
        edOutput,
      ),
    ).resolves.toBe(false);
  });

  it('rejects a small-order Ed25519 key', async () => {
    // The identity point, for which R = identity and S = 0 satisfy the equation for any message.
    const key = new Uint8Array(32);
    key[0] = 1;
    const signature = new Uint8Array(64);
    signature[0] = 1;
    await expect(
      verifySignOffchainMessage(
        {
          ...edInput,
          account: {
            ...edAccount,
            address: getAddressDecoder().decode(key),
            publicKey: key,
          },
          requiredSigners: [key],
        },
        {
          signature,
          signatureType: 'ed25519',
          signedOffchainMessage: offchainMessage(2, [key], 'Hi'),
        },
      ),
    ).resolves.toBe(false);
  });

  it.each([1, 2] as const)(
    'accepts an ML-DSA-44 signature only for version 2, given version %i',
    async messageVersion => {
      await expect(
        verifySignOffchainMessage(
          {...mlInput, messageVersion},
          mlSign(offchainMessage(messageVersion, [mlContext], 'Hi')),
          mlTypedSigner,
        ),
      ).resolves.toBe(messageVersion === 2);
    },
  );

  // Addresses of the vector's ML-DSA-44 key at other bumps, derived independently. 254 is canonical.
  it.each([
    {
      addressBytes:
        '20f66002a153a096f48d1072f1069241196d61f32cc87f2a37bee8fd1704c078',
      bump: 253,
      title: 'accepts a valid bump that is not the canonical one',
      valid: true,
    },
    {
      addressBytes:
        '7615036626ec66c72a6b72bdadfb53bcee5d317d9836333d6994563b3d2a8a12',
      bump: 255,
      title: 'rejects an on-curve ML-DSA-44 address',
      valid: false,
    },
  ])('$title', async ({addressBytes, bump, valid}) => {
    const context = hex(addressBytes);
    const address = getAddressDecoder().decode(context);
    await expect(
      verifySignOffchainMessage(
        {
          ...mlInput,
          account: {...mlAccount, address},
          requiredSigners: [context],
        },
        mlSign(offchainMessage(2, [context], 'Hi'), context),
        {...mlTypedSigner, address, bump},
      ),
    ).resolves.toBe(valid);
  });

  // 510, -2 and 254.5 each become the correct bump, 254, when stored in a byte.
  it.each([0, 253, 255, 256, 510, -2, 254.5, NaN, '254', undefined])(
    'rejects the ML-DSA-44 bump %j',
    async bump => {
      await expect(
        verifySignOffchainMessage(mlInput, mlOutput, {
          ...mlTypedSigner,
          bump: bump as number,
        }),
      ).resolves.toBe(false);
    },
  );

  it('rejects a bump that derives another address, even with a signature for that address', async () => {
    // The off-curve address of the vector's key at bump 253.
    const context = hex(
      '20f66002a153a096f48d1072f1069241196d61f32cc87f2a37bee8fd1704c078',
    );
    await expect(
      verifySignOffchainMessage(mlInput, mlSign(mlMessage, context), {
        ...mlTypedSigner,
        bump: 253,
      }),
    ).resolves.toBe(false);
  });

  it('rejects an ML-DSA-44 signature without the signer address as context', async () => {
    await expect(
      verifySignOffchainMessage(
        mlInput,
        {...mlOutput, signature: ml_dsa44.sign(mlMessage, secretKey)},
        mlTypedSigner,
      ),
    ).resolves.toBe(false);
  });

  it('rejects an ML-DSA-44 public key of the wrong length', async () => {
    const {publicKey} = mlAccount;
    for (const key of [publicKey.slice(1), new Uint8Array([...publicKey, 0])]) {
      await expect(
        verifySignOffchainMessage(
          {...mlInput, account: {...mlAccount, publicKey: key}},
          mlOutput,
          {...mlTypedSigner, publicKey: key},
        ),
      ).resolves.toBe(false);
    }
  });

  it.each([
    ['a plain array', (bytes: Uint8Array) => Array.from(bytes)],
    ['an ArrayBuffer', (bytes: Uint8Array) => bytes.slice().buffer],
    ['another typed array', (bytes: Uint8Array) => new Int8Array(bytes)],
    ['a string', () => 'bytes'],
    ['null', () => null],
    ['undefined', () => undefined],
  ])('returns false when bytes are %s', async (_, convert) => {
    const wrong = (bytes: Uint8Array) =>
      convert(bytes) as unknown as Uint8Array;
    const input = {...edInput, account: edTypedAccount};
    const results = [
      verifySignOffchainMessage(
        input,
        {...edOutput, signature: wrong(edOutput.signature)},
        edTypedSigner,
      ),
      verifySignOffchainMessage(
        input,
        {...edOutput, signedOffchainMessage: wrong(edMessage)},
        edTypedSigner,
      ),
      verifySignOffchainMessage(
        {...input, account: {...edTypedAccount, publicKey: wrong(edKey)}},
        edOutput,
        edTypedSigner,
      ),
      verifySignOffchainMessage(
        {...input, requiredSigners: [wrong(edKey)]},
        edOutput,
        edTypedSigner,
      ),
      verifySignOffchainMessage(input, edOutput, {
        ...edTypedSigner,
        publicKey: wrong(edKey),
      }),
    ];
    await expect(Promise.all(results)).resolves.toEqual(
      results.map(() => false),
    );
  });

  it.each(['signature', 'signedOffchainMessage'] as const)(
    'verifies the %s as it was when called',
    async field => {
      const output = {...edOutput, [field]: edOutput[field].slice()};
      const result = verifySignOffchainMessage(edInput, output);
      output[field].fill(0);
      await expect(result).resolves.toBe(true);
    },
  );

  it('does not verify a signature that is written after the call', async () => {
    const signature = new Uint8Array(64);
    const result = verifySignOffchainMessage(edInput, {
      ...edOutput,
      signature,
    });
    signature.set(edOutput.signature);
    await expect(result).resolves.toBe(false);
  });

  it('does not verify signed bytes that are written after the call', async () => {
    const other = offchainMessage(2, [edKey], 'Yo');
    const {signature} = await edSign(other);
    const signedOffchainMessage = edMessage.slice();
    const result = verifySignOffchainMessage(edInput, {
      ...edOutput,
      signature,
      signedOffchainMessage,
    });
    signedOffchainMessage.set(other);
    await expect(result).resolves.toBe(false);
  });

  it('copies bytes without running their iterator', async () => {
    const signature = edOutput.signature.slice();
    // A wallet can supply an endless iterator. This empty one shows whether it runs, without a hang.
    signature[Symbol.iterator] = () => new Uint8Array().values();
    await expect(
      verifySignOffchainMessage(edInput, {...edOutput, signature}),
    ).resolves.toBe(true);
  });

  it.each([
    ['an object with the prototype of one', () => ({})],
    [
      'a DataView with the prototype of one',
      () => new DataView(edMessage.buffer),
    ],
  ])('rejects %s in place of a Uint8Array', async (_, create) => {
    // Its iterator yields the valid signature, so only its type can reject it.
    const signature = Object.defineProperty(
      Object.setPrototypeOf(create(), Uint8Array.prototype) as Uint8Array,
      Symbol.iterator,
      {value: () => edOutput.signature.values()},
    );
    await expect(
      verifySignOffchainMessage(edInput, {...edOutput, signature}),
    ).resolves.toBe(false);
  });

  it('verifies typed arrays of another realm', async () => {
    const foreign = (bytes: Uint8Array) => {
      const copy = runInNewContext('new Uint8Array(length)', {
        length: bytes.length,
      }) as Uint8Array;
      copy.set(bytes);
      return copy;
    };
    const signature = foreign(edOutput.signature);
    expect(signature).not.toBeInstanceOf(Uint8Array);
    await expect(
      verifySignOffchainMessage(
        {
          ...edInput,
          account: {...edTypedAccount, publicKey: foreign(edKey)},
          requiredSigners: [foreign(edKey)],
        },
        {
          ...edOutput,
          signature,
          signedOffchainMessage: foreign(edMessage),
        },
        {...edTypedSigner, publicKey: foreign(edKey)},
      ),
    ).resolves.toBe(true);
  });

  it('returns false instead of throwing for malformed input', async () => {
    const throwing = {
      get publicKey(): Uint8Array {
        throw new Error('unreadable');
      },
    } as unknown as SolanaTypedSigner;
    const calls: [unknown, unknown, unknown?][] = [
      [null, edOutput],
      [edInput, undefined],
      [{...edInput, account: undefined}, edOutput],
      [{...edInput, account: {...edAccount, features: undefined}}, edOutput],
      [{...edInput, account: {...edAccount, address: '!'}}, edOutput],
      [{...edInput, message: 1}, edOutput],
      [{...edInput, requiredSigners: undefined}, edOutput],
      [{...edInput, account: edTypedAccount}, edOutput, throwing],
    ];
    for (const args of calls) {
      await expect(
        verifySignOffchainMessage(
          ...(args as Parameters<typeof verifySignOffchainMessage>),
        ),
      ).resolves.toBe(false);
    }
  });
});
