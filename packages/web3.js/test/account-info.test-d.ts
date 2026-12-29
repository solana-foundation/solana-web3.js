import {expectTypeOf} from 'vitest';

import type {
  AccountInfoWithSpace,
  Connection,
  GetAccountInfoConfig,
  GetAccountInfoWithEncodingConfig,
  GetMultipleAccountsConfig,
  GetMultipleAccountsWithEncodingConfig,
  ParsedAccountData,
  PublicKey,
} from '../src';

declare const connection: Connection;
declare const address: PublicKey;
const invalidConfig = {
  commitment: 'confirmed',
  dataSlice: {offset: 0, length: 32},
  encoding: 'jsonParsed',
} as const;

type Bytes = AccountInfoWithSpace<Uint8Array> | null;
type ParsedOrBytes = AccountInfoWithSpace<
  ParsedAccountData | Uint8Array
> | null;

declare const accountInfoConfig: GetAccountInfoConfig;
declare const accountInfoEncodingConfig: GetAccountInfoWithEncodingConfig;

expectTypeOf(await connection.getAccountInfo(address)).toEqualTypeOf<Bytes>();
expectTypeOf(
  await connection.getAccountInfo(address, 'confirmed'),
).toEqualTypeOf<Bytes>();
expectTypeOf(
  await connection.getAccountInfo(address, accountInfoConfig),
).toEqualTypeOf<Bytes>();
expectTypeOf(
  await connection.getAccountInfo(address, {
    encoding: 'base64',
    dataSlice: {offset: 0, length: 32},
  }),
).toEqualTypeOf<Bytes>();
expectTypeOf(
  await connection.getAccountInfo(address, {encoding: 'jsonParsed'}),
).toEqualTypeOf<ParsedOrBytes>();
expectTypeOf(
  await connection.getAccountInfo(address, accountInfoEncodingConfig),
).toEqualTypeOf<ParsedOrBytes>();
// @ts-expect-error Parsed account data cannot be sliced.
await connection.getAccountInfo(address, invalidConfig);

expectTypeOf(
  (await connection.getAccountInfoAndContext(address)).value,
).toEqualTypeOf<Bytes>();
expectTypeOf(
  (await connection.getAccountInfoAndContext(address, accountInfoConfig)).value,
).toEqualTypeOf<Bytes>();
expectTypeOf(
  (
    await connection.getAccountInfoAndContext(address, {
      commitment: 'confirmed',
      encoding: 'jsonParsed',
    })
  ).value,
).toEqualTypeOf<ParsedOrBytes>();
expectTypeOf(
  (
    await connection.getAccountInfoAndContext(
      address,
      accountInfoEncodingConfig,
    )
  ).value,
).toEqualTypeOf<ParsedOrBytes>();
// @ts-expect-error Parsed account data cannot be sliced.
await connection.getAccountInfoAndContext(address, invalidConfig);

expectTypeOf(
  (await connection.getParsedAccountInfo(address, accountInfoConfig)).value,
).toEqualTypeOf<ParsedOrBytes>();

declare const multipleConfig: GetMultipleAccountsConfig;
declare const multipleEncodingConfig: GetMultipleAccountsWithEncodingConfig;

expectTypeOf(await connection.getMultipleAccountsInfo([address])).toEqualTypeOf<
  Bytes[]
>();
expectTypeOf(
  await connection.getMultipleAccountsInfo([address], multipleConfig),
).toEqualTypeOf<Bytes[]>();
expectTypeOf(
  await connection.getMultipleAccountsInfo([address], {
    encoding: 'jsonParsed',
  }),
).toEqualTypeOf<ParsedOrBytes[]>();
expectTypeOf(
  await connection.getMultipleAccountsInfo([address], multipleEncodingConfig),
).toEqualTypeOf<ParsedOrBytes[]>();
// @ts-expect-error Parsed account data cannot be sliced.
await connection.getMultipleAccountsInfo([address], invalidConfig);

expectTypeOf(
  (await connection.getMultipleAccountsInfoAndContext([address], 'confirmed'))
    .value,
).toEqualTypeOf<Bytes[]>();
expectTypeOf(
  (
    await connection.getMultipleAccountsInfoAndContext([address], {
      encoding: 'base64',
    })
  ).value,
).toEqualTypeOf<Bytes[]>();
expectTypeOf(
  (
    await connection.getMultipleAccountsInfoAndContext([address], {
      encoding: 'jsonParsed',
    })
  ).value,
).toEqualTypeOf<ParsedOrBytes[]>();
expectTypeOf(
  (
    await connection.getMultipleAccountsInfoAndContext(
      [address],
      multipleEncodingConfig,
    )
  ).value,
).toEqualTypeOf<ParsedOrBytes[]>();
// @ts-expect-error Parsed account data cannot be sliced.
await connection.getMultipleAccountsInfoAndContext([address], invalidConfig);

expectTypeOf(
  (await connection.getMultipleParsedAccounts([address], multipleConfig)).value,
).toEqualTypeOf<ParsedOrBytes[]>();
