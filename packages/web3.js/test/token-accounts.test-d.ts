import {expectTypeOf} from 'vitest';

import type {
  Connection,
  GetTokenAccountsByDelegateConfig,
  GetTokenAccountsByDelegateWithEncodingConfig,
  GetTokenAccountsByOwnerConfig,
  GetTokenAccountsByOwnerWithEncodingConfig,
  ParsedAccountData,
  PublicKey,
  TokenAccountsFilter,
} from '../src';

declare const connection: Connection;
declare const address: PublicKey;
declare const filter: TokenAccountsFilter;
const invalidConfig = {
  encoding: 'jsonParsed',
  dataSlice: {offset: 0, length: 32},
} as const;

declare const delegateConfig: GetTokenAccountsByDelegateConfig;
declare const delegateEncodingConfig: GetTokenAccountsByDelegateWithEncodingConfig;

const delegateDefault = await connection.getTokenAccountsByDelegate(
  address,
  filter,
);
expectTypeOf(delegateDefault.value[0].account.data).toEqualTypeOf<Uint8Array>();
const delegateLegacy = await connection.getTokenAccountsByDelegate(
  address,
  filter,
  delegateConfig,
);
expectTypeOf(delegateLegacy.value[0].account.data).toEqualTypeOf<Uint8Array>();
const delegateParsed = await connection.getTokenAccountsByDelegate(
  address,
  filter,
  {encoding: 'jsonParsed'},
);
expectTypeOf(
  delegateParsed.value[0].account.data,
).toEqualTypeOf<ParsedAccountData>();
const delegateUnion = await connection.getTokenAccountsByDelegate(
  address,
  filter,
  delegateEncodingConfig,
);
expectTypeOf(delegateUnion.value[0].account.data).toEqualTypeOf<
  ParsedAccountData | Uint8Array
>();
// @ts-expect-error Parsed account data cannot be sliced.
await connection.getTokenAccountsByDelegate(address, filter, invalidConfig);

declare const ownerConfig: GetTokenAccountsByOwnerConfig;
declare const ownerEncodingConfig: GetTokenAccountsByOwnerWithEncodingConfig;

const ownerDefault = await connection.getTokenAccountsByOwner(address, filter);
expectTypeOf(ownerDefault.value[0].account.data).toEqualTypeOf<Uint8Array>();
const ownerLegacy = await connection.getTokenAccountsByOwner(
  address,
  filter,
  ownerConfig,
);
expectTypeOf(ownerLegacy.value[0].account.data).toEqualTypeOf<Uint8Array>();
const ownerParsed = await connection.getTokenAccountsByOwner(address, filter, {
  encoding: 'jsonParsed',
});
expectTypeOf(
  ownerParsed.value[0].account.data,
).toEqualTypeOf<ParsedAccountData>();
const ownerUnion = await connection.getTokenAccountsByOwner(
  address,
  filter,
  ownerEncodingConfig,
);
expectTypeOf(ownerUnion.value[0].account.data).toEqualTypeOf<
  ParsedAccountData | Uint8Array
>();
// @ts-expect-error Parsed account data cannot be sliced.
await connection.getTokenAccountsByOwner(address, filter, invalidConfig);
