import assert from 'node:assert/strict';

import {getAddMemoInstruction} from '@solana-program/memo';
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  MlDsa44Keypair,
  type PublicKey,
  SystemProgram,
  TransactionV2,
} from '@solana/web3.js';

const connection = new Connection(
  process.env.RPC_URL ?? 'https://edgenet.solana.com',
  'confirmed',
);

async function airdrop(address: PublicKey) {
  const signature = await connection.requestAirdrop(address, LAMPORTS_PER_SOL);
  const latestBlockhash = await connection.getLatestBlockhash();
  await connection.confirmTransaction({signature, ...latestBlockhash});
}

// An ML-DSA-44 public key is 1,312 bytes, too long to be an account address.
// The keypair signs for `signerAddress`, a 32-byte address derived from that
// public key, which is funded and referenced like any other account.
const payer = await MlDsa44Keypair.generate();
const cosigner = await MlDsa44Keypair.generate();
console.log('ML-DSA-44 fee payer:', payer.signerAddress.toBase58());
console.log('ML-DSA-44 co-signer:', cosigner.signerAddress.toBase58());

// A v2 transaction can mix signature schemes, so a regular Ed25519 keypair
// signs the same transaction.
const owner = await Keypair.generate();
const recipient = await Keypair.generate();

await airdrop(payer.signerAddress);
await airdrop(cosigner.signerAddress);
await airdrop(owner.publicKey);

const {blockhash, lastValidBlockHeight} = await connection.getLatestBlockhash();
const transaction = new TransactionV2({
  feePayer: payer.signerAddress,
  recentBlockhash: blockhash,
}).add(
  SystemProgram.transfer({
    fromPubkey: payer.signerAddress,
    lamports: 1_000_000n,
    toPubkey: recipient.publicKey,
  }),
  SystemProgram.transfer({
    fromPubkey: cosigner.signerAddress,
    lamports: 2_000_000n,
    toPubkey: recipient.publicKey,
  }),
  SystemProgram.transfer({
    fromPubkey: owner.publicKey,
    lamports: 3_000_000n,
    toPubkey: recipient.publicKey,
  }),
  getAddMemoInstruction({memo: 'web3.js txn v2 experiment'}),
);

// A v2 message has the format of a v1 message and carries its resource limits
// itself: without a compute unit limit and a loaded accounts data size limit
// the transaction is budgeted zero compute units and zero bytes of loaded
// account data, and fails. Estimating simulates the transaction, which needs
// no signatures, and sets both limits from what the simulation used.
await transaction.estimateAndSetResourceLimits(connection);
const {computeUnitLimit, loadedAccountsDataSizeLimit} =
  transaction.message.transactionConfig ?? {};
assert.ok(computeUnitLimit);
assert.ok(loadedAccountsDataSizeLimit);
console.log(
  `Estimated limits: ${computeUnitLimit} compute units, ${loadedAccountsDataSizeLimit} bytes of loaded account data`,
);

// The priority fee is a flat fee in lamports for the whole transaction rather
// than a price per compute unit.
transaction.setPriorityFeeLamports(1_000n);

// Each ML-DSA-44 signature travels with its 1,312-byte public key and is
// 2,420 bytes itself, so two of them need more than the 4,096 bytes a v1
// transaction is limited to without SIMD-0742.
await transaction.sign(payer, cosigner, owner);
assert.ok(await transaction.verifySignatures());
const wireTransaction = transaction.serialize();
assert.ok(wireTransaction.length > 4096);
console.log(
  `Signed transaction: ${wireTransaction.length} of ${transaction.sizeLimit} bytes`,
);

// A v2 transaction is identified by a hash of its message rather than by its
// fee payer's signature. The RPC returns that ID when the transaction is sent
// and accepts it wherever it accepts a signature.
const transactionId = await connection.sendTransaction(transaction);
assert.equal(transactionId, transaction.id);

const {value: confirmation} = await connection.confirmTransaction({
  blockhash,
  lastValidBlockHeight,
  signature: transactionId,
});
assert.equal(confirmation.err, null);

const {value: status} = await connection.getSignatureStatus(transactionId);
assert.equal(status?.err, null);

// The RPC returns a v2 transaction as base64 wire bytes, which
// `TransactionV2.from` parses with every typed signature intact.
const response = await connection.getTransaction(transactionId, {
  encoding: 'base64',
  maxSupportedTransactionVersion: 2,
});
assert.ok(response);
assert.equal(response.version, 2);
const fetched = await TransactionV2.from(
  Buffer.from(response.transaction[0], 'base64'),
);
assert.equal(fetched.id, transactionId);
assert.ok(await fetched.verifySignatures());
assert.deepEqual(fetched.serialize(), wireTransaction);

const payerBalance = await connection.getBalance(payer.signerAddress);
const recipientBalance = await connection.getBalance(recipient.publicKey);
assert.equal(recipientBalance, 6_000_000n);
assert.ok(payerBalance < BigInt(LAMPORTS_PER_SOL) - 1_000_000n);

console.log('Transaction ID:', transactionId);
console.log('Confirmation status:', status?.confirmationStatus);
