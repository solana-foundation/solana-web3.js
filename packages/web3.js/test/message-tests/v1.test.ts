import {
  AccountRole,
  blockhash,
  getCompiledTransactionMessageDecoder,
  SOLANA_ERROR__CODECS__EXPECTED_DECODER_TO_CONSUME_ENTIRE_BYTE_ARRAY,
  SolanaError,
  sequentialInstructionPlan,
  type Instruction as KitInstruction,
} from '@solana/kit';
import {describe, expect, it} from 'vitest';

import {
  Message,
  MessageAccountKeys,
  MessageV0,
  MessageV1,
} from '../../src/message';
import {PublicKey} from '../../src/publickey';
import {TransactionInstruction} from '../../src/transaction';
import {getUniqueAddress} from '../utils/address';

// Base58-encoded SHA-256 digest of "test".
const TEST_RECENT_BLOCKHASH = blockhash(
  'Bjj4AWTNrjQVHqgWbP2XaxXz4DYH1WZMyERHxsad7b2w',
);

function createTestKeys(count: number): Array<PublicKey> {
  return Array.from({length: count}, () => getUniqueAddress());
}

describe('MessageV1', () => {
  it('getAccountKeys', () => {
    const staticAccountKeys = createTestKeys(3);
    const message = new MessageV1({
      header: {
        numRequiredSignatures: 1,
        numReadonlySignedAccounts: 0,
        numReadonlyUnsignedAccounts: 0,
      },
      recentBlockhash: TEST_RECENT_BLOCKHASH,
      staticAccountKeys,
      compiledInstructions: [],
    });

    expect(message.getAccountKeys()).to.eql(
      new MessageAccountKeys(staticAccountKeys),
    );
  });

  it('compile', () => {
    const keys = createTestKeys(7);
    const recentBlockhash = TEST_RECENT_BLOCKHASH;
    const payerKey = keys[0];
    const instructions = [
      new TransactionInstruction({
        programId: keys[4],
        keys: [
          {pubkey: keys[1], isSigner: true, isWritable: true},
          {pubkey: keys[2], isSigner: false, isWritable: false},
          {pubkey: keys[3], isSigner: false, isWritable: false},
        ],
        data: new Uint8Array(1),
      }),
      new TransactionInstruction({
        programId: keys[1],
        keys: [
          {pubkey: keys[2], isSigner: true, isWritable: false},
          {pubkey: keys[3], isSigner: false, isWritable: true},
        ],
        data: new Uint8Array(2),
      }),
      new TransactionInstruction({
        programId: keys[3],
        keys: [
          {pubkey: keys[5], isSigner: false, isWritable: true},
          {pubkey: keys[6], isSigner: false, isWritable: false},
        ],
        data: new Uint8Array(3),
      }),
    ];

    const message = MessageV1.compile({
      payerKey,
      recentBlockhash,
      instructions,
      transactionConfig: {computeUnitLimit: 400_000},
    });

    expect(message.staticAccountKeys).to.eql([
      payerKey, // payer is first
      keys[1], // other writable signer
      keys[2], // sole readonly signer
      keys[3], // sole writable non-signer
      keys[5], // other writable non-signer
      keys[4], // readonly non-signer
      keys[6], // readonly non-signer
    ]);
    expect(message.header).to.eql({
      numRequiredSignatures: 3,
      numReadonlySignedAccounts: 1,
      numReadonlyUnsignedAccounts: 2,
    });
    expect(message.compiledInstructions).to.eql([
      {
        programIdIndex: 5,
        accountKeyIndexes: [1, 2, 3],
        data: new Uint8Array(1),
      },
      {
        programIdIndex: 1,
        accountKeyIndexes: [2, 3],
        data: new Uint8Array(2),
      },
      {
        programIdIndex: 3,
        accountKeyIndexes: [4, 6],
        data: new Uint8Array(3),
      },
    ]);
    expect(message.recentBlockhash).to.eq(recentBlockhash);
    expect(message.transactionConfig).to.eql({computeUnitLimit: 400_000});
  });

  it('compiles with Kit instructions', () => {
    const keys = createTestKeys(7);
    const payerKey = keys[0];
    const recentBlockhash = TEST_RECENT_BLOCKHASH;
    const kitInstruction = {
      programAddress: keys[3].toBase58(),
      accounts: [
        {
          address: keys[1].toBase58(),
          role: AccountRole.WRITABLE_SIGNER,
        },
        {address: keys[5].toBase58(), role: AccountRole.WRITABLE},
        {address: keys[6].toBase58(), role: AccountRole.READONLY},
      ],
      data: new Uint8Array(3),
    } satisfies KitInstruction;
    const legacyInstruction = new TransactionInstruction({
      programId: keys[3],
      keys: [
        {pubkey: keys[1], isSigner: true, isWritable: true},
        {pubkey: keys[5], isSigner: false, isWritable: true},
        {pubkey: keys[6], isSigner: false, isWritable: false},
      ],
      data: new Uint8Array(3),
    });

    const messageFromKitInstruction = MessageV1.compile({
      payerKey,
      recentBlockhash,
      instructions: [kitInstruction],
    });
    const messageFromLegacyInstruction = MessageV1.compile({
      payerKey,
      recentBlockhash,
      instructions: [legacyInstruction],
    });

    expect(messageFromKitInstruction.serialize()).to.deep.equal(
      messageFromLegacyInstruction.serialize(),
    );
  });

  it('compiles with an InstructionPlan input', () => {
    const keys = createTestKeys(7);
    const payerKey = keys[0];
    const kitIx = (data: number): KitInstruction => ({
      accounts: [
        {address: keys[1].toBase58(), role: AccountRole.WRITABLE_SIGNER},
        {address: keys[5].toBase58(), role: AccountRole.WRITABLE},
      ],
      data: new Uint8Array([data]),
      programAddress: keys[3].toBase58(),
    });

    const fromPlan = MessageV1.compile({
      instructions: [sequentialInstructionPlan([kitIx(1), kitIx(2)])],
      payerKey,
      recentBlockhash: TEST_RECENT_BLOCKHASH,
    });
    const fromFlat = MessageV1.compile({
      instructions: [kitIx(1), kitIx(2)],
      payerKey,
      recentBlockhash: TEST_RECENT_BLOCKHASH,
    });

    expect(fromPlan.serialize()).to.deep.equal(fromFlat.serialize());
  });

  it('serializes with the version 1 prefix byte', () => {
    const message = MessageV1.compile({
      payerKey: getUniqueAddress(),
      recentBlockhash: TEST_RECENT_BLOCKHASH,
      instructions: [],
    });
    const serialized = message.serialize();
    expect(serialized[0]).to.eq(0x81);
  });

  it('serialize and deserialize', () => {
    const messageV1 = new MessageV1({
      header: {
        numRequiredSignatures: 1,
        numReadonlySignedAccounts: 0,
        numReadonlyUnsignedAccounts: 1,
      },
      staticAccountKeys: [
        new PublicKey(1),
        new PublicKey(2),
        new PublicKey(3),
        new PublicKey(4),
      ],
      compiledInstructions: [
        {
          programIdIndex: 1,
          accountKeyIndexes: [2, 3],
          data: new Uint8Array(10),
        },
      ],
      recentBlockhash: blockhash(new PublicKey(0).toString()),
      transactionConfig: {
        computeUnitLimit: 300_000,
        heapSize: 65_536,
        loadedAccountsDataSizeLimit: 1_000_000,
        priorityFeeLamports: 5_000n,
      },
    });
    const serializedMessage = messageV1.serialize();
    const deserializedMessage = MessageV1.deserialize(serializedMessage);
    expect(deserializedMessage.header).to.eql(messageV1.header);
    expect(deserializedMessage.staticAccountKeys).to.eql(
      messageV1.staticAccountKeys,
    );
    expect(deserializedMessage.recentBlockhash).to.eq(
      messageV1.recentBlockhash,
    );
    expect(deserializedMessage.compiledInstructions).to.eql(
      messageV1.compiledInstructions,
    );
    expect(deserializedMessage.transactionConfig).to.eql({
      computeUnitLimit: 300_000,
      heapSize: 65_536,
      loadedAccountsDataSizeLimit: 1_000_000,
      priorityFeeLamports: 5_000n,
    });
  });

  it('compiles and round trips the maximum of 64 instructions', () => {
    const payerKey = getUniqueAddress();
    const programId = getUniqueAddress();
    const [recipientA, recipientB] = createTestKeys(2);
    const instructions = Array.from(
      {length: 64},
      (_, index) =>
        new TransactionInstruction({
          programId,
          keys: [
            {pubkey: payerKey, isSigner: true, isWritable: true},
            {
              pubkey: index % 2 === 0 ? recipientA : recipientB,
              isSigner: false,
              isWritable: true,
            },
          ],
          data: Uint8Array.from([index]),
        }),
    );
    const message = MessageV1.compile({
      payerKey,
      recentBlockhash: TEST_RECENT_BLOCKHASH,
      instructions,
    });
    expect(message.compiledInstructions).to.have.length(64);
    const deserialized = MessageV1.deserialize(message.serialize());
    expect(deserialized.compiledInstructions).to.eql(
      message.compiledInstructions,
    );
    expect(deserialized.serialize()).to.eql(message.serialize());
  });

  it('rejects compiling more than 64 instructions', () => {
    const payerKey = getUniqueAddress();
    const programId = getUniqueAddress();
    const instructions = Array.from(
      {length: 65},
      () =>
        new TransactionInstruction({
          programId,
          keys: [{pubkey: payerKey, isSigner: true, isWritable: true}],
          data: new Uint8Array(0),
        }),
    );
    expect(() =>
      MessageV1.compile({
        payerKey,
        recentBlockhash: TEST_RECENT_BLOCKHASH,
        instructions,
      }),
    ).to.throw(
      'Version 1 messages support at most 64 instructions but found 65',
    );
  });

  it('compiles with 12 signers and rejects more than 12 signers', () => {
    const payerKey = getUniqueAddress();
    const programId = getUniqueAddress();
    const cosigners = createTestKeys(12);
    const maxMessage = MessageV1.compile({
      payerKey,
      recentBlockhash: TEST_RECENT_BLOCKHASH,
      instructions: [
        new TransactionInstruction({
          programId,
          keys: cosigners.slice(0, 11).map(pubkey => ({
            pubkey,
            isSigner: true,
            isWritable: false,
          })),
          data: new Uint8Array(0),
        }),
      ],
    });
    expect(maxMessage.header.numRequiredSignatures).to.equal(12);

    expect(() =>
      MessageV1.compile({
        payerKey,
        recentBlockhash: TEST_RECENT_BLOCKHASH,
        instructions: [
          new TransactionInstruction({
            programId,
            keys: cosigners.map(pubkey => ({
              pubkey,
              isSigner: true,
              isWritable: false,
            })),
            data: new Uint8Array(0),
          }),
        ],
      }),
    ).to.throw('Version 1 messages support at most 12 signers but found 13');
  });

  it('compiles with 64 account addresses and rejects more than 64 account addresses', () => {
    const payerKey = getUniqueAddress();
    const programId = getUniqueAddress();
    const accounts = createTestKeys(63);
    const maxMessage = MessageV1.compile({
      payerKey,
      recentBlockhash: TEST_RECENT_BLOCKHASH,
      instructions: [
        new TransactionInstruction({
          programId,
          keys: accounts.slice(0, 62).map(pubkey => ({
            pubkey,
            isSigner: false,
            isWritable: false,
          })),
          data: new Uint8Array(0),
        }),
      ],
    });
    expect(maxMessage.staticAccountKeys).to.have.length(64);

    expect(() =>
      MessageV1.compile({
        payerKey,
        recentBlockhash: TEST_RECENT_BLOCKHASH,
        instructions: [
          new TransactionInstruction({
            programId,
            keys: accounts.map(pubkey => ({
              pubkey,
              isSigner: false,
              isWritable: false,
            })),
            data: new Uint8Array(0),
          }),
        ],
      }),
    ).to.throw(
      'Version 1 messages support at most 64 account addresses but found 65',
    );
  });

  it('compiles an instruction with 255 accounts and rejects more than 255 accounts', () => {
    const payerKey = getUniqueAddress();
    const programId = getUniqueAddress();
    const repeatedKey = getUniqueAddress();
    const maxMessage = MessageV1.compile({
      payerKey,
      recentBlockhash: TEST_RECENT_BLOCKHASH,
      instructions: [
        new TransactionInstruction({
          programId,
          keys: Array.from({length: 255}, () => ({
            pubkey: repeatedKey,
            isSigner: false,
            isWritable: false,
          })),
          data: new Uint8Array(0),
        }),
      ],
    });
    expect(maxMessage.compiledInstructions[0].accountKeyIndexes).to.have.length(
      255,
    );

    expect(() =>
      MessageV1.compile({
        payerKey,
        recentBlockhash: TEST_RECENT_BLOCKHASH,
        instructions: [
          new TransactionInstruction({
            programId,
            keys: Array.from({length: 256}, () => ({
              pubkey: repeatedKey,
              isSigner: false,
              isWritable: false,
            })),
            data: new Uint8Array(0),
          }),
        ],
      }),
    ).to.throw(
      'Version 1 messages support at most 255 accounts per instruction but instruction 0 has 256',
    );
  });

  it('round trips an empty transaction config as undefined', () => {
    const message = MessageV1.compile({
      payerKey: getUniqueAddress(),
      recentBlockhash: TEST_RECENT_BLOCKHASH,
      instructions: [],
    });
    expect(message.transactionConfig).to.be.undefined;
    const deserialized = MessageV1.deserialize(message.serialize());
    expect(deserialized.transactionConfig).to.be.undefined;
  });

  it('serialized bytes decode with the kit message decoder', () => {
    const message = MessageV1.compile({
      payerKey: getUniqueAddress(),
      recentBlockhash: TEST_RECENT_BLOCKHASH,
      instructions: [],
      transactionConfig: {
        computeUnitLimit: 200_000,
        priorityFeeLamports: 1_234n,
      },
    });
    const decoded = getCompiledTransactionMessageDecoder().decode(
      message.serialize(),
    );
    expect(decoded.version).to.eq(1);
    if (decoded.version !== 1) {
      throw new Error('unreachable');
    }
    expect(decoded.configMask).to.eq(0b111);
    expect(decoded.configValues).to.eql([
      {kind: 'u64', value: 1_234n},
      {kind: 'u32', value: 200_000},
    ]);
  });

  it('deserialize failures', () => {
    const compileArgs = {
      instructions: [],
      payerKey: getUniqueAddress(),
      recentBlockhash: TEST_RECENT_BLOCKHASH,
    };

    expect(() => {
      MessageV1.deserialize(Message.compile(compileArgs).serialize());
    }).to.throw('Expected versioned message but received legacy message');

    expect(() => {
      MessageV1.deserialize(MessageV0.compile(compileArgs).serialize());
    }).to.throw(
      'Expected versioned message with version 1 but found version 0',
    );

    const serialized = MessageV1.compile(compileArgs).serialize();
    const withTrailingByte = new Uint8Array(serialized.length + 1);
    withTrailingByte.set(serialized);
    expect(() => {
      MessageV1.deserialize(withTrailingByte);
    }).toThrow(
      new SolanaError(
        SOLANA_ERROR__CODECS__EXPECTED_DECODER_TO_CONSUME_ENTIRE_BYTE_ARRAY,
        {expectedLength: serialized.length, numExcessBytes: 1},
      ),
    );
  });

  it('copies the header so later mutation of the argument does not change the message', () => {
    const header = {
      numRequiredSignatures: 1,
      numReadonlySignedAccounts: 0,
      numReadonlyUnsignedAccounts: 2,
    };
    const message = new MessageV1({
      header,
      recentBlockhash: TEST_RECENT_BLOCKHASH,
      staticAccountKeys: createTestKeys(3),
      compiledInstructions: [],
    });
    const serializedBefore = message.serialize();
    expect(message.isAccountWritable(1)).to.be.false;
    header.numRequiredSignatures = 2;
    header.numReadonlySignedAccounts = 1;
    header.numReadonlyUnsignedAccounts = 1;
    expect(message.header).to.eql({
      numRequiredSignatures: 1,
      numReadonlySignedAccounts: 0,
      numReadonlyUnsignedAccounts: 2,
    });
    expect(message.isAccountWritable(1)).to.be.false;
    expect(message.serialize()).to.eql(serializedBefore);
    expect(Object.isFrozen(message.header)).to.be.true;
  });

  it('rejects a config mask with unsupported bits set', () => {
    const message = MessageV1.compile({
      instructions: [
        new TransactionInstruction({
          programId: getUniqueAddress(),
          keys: [],
          data: new Uint8Array([0xab]),
        }),
      ],
      payerKey: getUniqueAddress(),
      recentBlockhash: TEST_RECENT_BLOCKHASH,
    });
    const serialized = message.serialize();
    const configMaskOffset = 4;
    serialized[configMaskOffset] |= 0b10_0000;

    const deserialize = () => MessageV1.deserialize(serialized);

    expect(deserialize).to.throw(
      'Unexpected bits set in the transaction config mask',
    );
  });

  it('isAccountWritable', () => {
    const staticAccountKeys = [
      getUniqueAddress(),
      getUniqueAddress(),
      getUniqueAddress(),
      getUniqueAddress(),
    ];

    const message = new MessageV1({
      header: {
        numRequiredSignatures: 2,
        numReadonlySignedAccounts: 1,
        numReadonlyUnsignedAccounts: 1,
      },
      recentBlockhash: TEST_RECENT_BLOCKHASH,
      staticAccountKeys,
      compiledInstructions: [],
    });

    expect(message.isAccountWritable(0)).to.be.true;
    expect(message.isAccountWritable(1)).to.be.false;
    expect(message.isAccountWritable(2)).to.be.true;
    expect(message.isAccountWritable(3)).to.be.false;
    expect(message.isAccountWritable(4)).to.be.false;
  });

  it('isAccountSigner', () => {
    const staticAccountKeys = [
      getUniqueAddress(),
      getUniqueAddress(),
      getUniqueAddress(),
      getUniqueAddress(),
    ];

    const message = new MessageV1({
      header: {
        numRequiredSignatures: 2,
        numReadonlySignedAccounts: 1,
        numReadonlyUnsignedAccounts: 1,
      },
      recentBlockhash: TEST_RECENT_BLOCKHASH,
      staticAccountKeys,
      compiledInstructions: [],
    });

    expect(message.isAccountSigner(0)).to.be.true;
    expect(message.isAccountSigner(1)).to.be.true;
    for (let i = 2; i < 4; i++) {
      expect(message.isAccountSigner(i)).to.be.false;
    }
  });
});
