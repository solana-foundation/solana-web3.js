import {expectTypeOf} from 'vitest';

import type {
  AccountInfoWithSpace,
  Connection,
  GetParsedProgramAccountsConfig,
  GetProgramAccountsConfig,
  GetProgramAccountsResponse,
  GetProgramAccountsWithEncodingConfig,
  ParsedAccountData,
  PublicKey,
  RpcResponseAndContext,
} from '../src';

declare const connection: Connection;
declare const programId: PublicKey;
declare const withContext: boolean;
declare const legacyConfig: GetProgramAccountsConfig;
declare const parsedConfig: GetParsedProgramAccountsConfig;
declare const encodingConfig: GetProgramAccountsWithEncodingConfig;
declare const encoding: 'base64' | 'jsonParsed';
const filters = [{dataSize: 165}];
const invalidConfig = {
  dataSlice: {offset: 0, length: 32},
  encoding: 'jsonParsed',
} as const;

type ParsedOrBytes = ParsedAccountData | Uint8Array;
type ParsedAccounts = Array<{
  account: AccountInfoWithSpace<ParsedOrBytes>;
  pubkey: PublicKey;
}>;
type EncodingAccounts = readonly Readonly<{
  account: AccountInfoWithSpace<ParsedOrBytes>;
  pubkey: PublicKey;
}>[];

expectTypeOf(
  await connection.getProgramAccounts(programId),
).toEqualTypeOf<GetProgramAccountsResponse>();
expectTypeOf(
  await connection.getProgramAccounts(programId, 'confirmed'),
).toEqualTypeOf<GetProgramAccountsResponse>();
expectTypeOf(
  await connection.getProgramAccounts(programId, legacyConfig),
).toEqualTypeOf<GetProgramAccountsResponse>();
expectTypeOf(
  await connection.getProgramAccounts(programId, {
    dataSlice: {offset: 0, length: 32},
    encoding: 'base64',
    filters,
  }),
).toEqualTypeOf<GetProgramAccountsResponse>();
expectTypeOf(
  await connection.getProgramAccounts(programId, {withContext}),
).toEqualTypeOf<GetProgramAccountsResponse>();
expectTypeOf(
  await connection.getProgramAccounts(programId, {
    ...legacyConfig,
    withContext: true,
  }),
).toEqualTypeOf<RpcResponseAndContext<GetProgramAccountsResponse>>();

expectTypeOf(
  await connection.getProgramAccounts(programId, {
    encoding: 'jsonParsed',
    filters,
  }),
).toEqualTypeOf<ParsedAccounts>();
expectTypeOf(
  await connection.getProgramAccounts(programId, {
    encoding: 'jsonParsed',
    withContext: false,
  }),
).toEqualTypeOf<ParsedAccounts>();
expectTypeOf(
  await connection.getProgramAccounts(programId, {
    commitment: 'confirmed',
    encoding: 'jsonParsed',
    filters,
    withContext: true,
  }),
).toEqualTypeOf<RpcResponseAndContext<ParsedAccounts>>();
expectTypeOf(
  await connection.getProgramAccounts(programId, {
    encoding: 'jsonParsed',
    withContext,
  }),
).toEqualTypeOf<EncodingAccounts | RpcResponseAndContext<EncodingAccounts>>();
expectTypeOf(
  await connection.getProgramAccounts(programId, encodingConfig),
).toEqualTypeOf<EncodingAccounts | RpcResponseAndContext<EncodingAccounts>>();
expectTypeOf(
  await connection.getProgramAccounts(programId, {encoding}),
).toEqualTypeOf<EncodingAccounts>();
expectTypeOf(
  await connection.getProgramAccounts(programId, {
    ...encodingConfig,
    withContext: false,
  }),
).toEqualTypeOf<EncodingAccounts>();
expectTypeOf(
  await connection.getProgramAccounts(programId, {
    ...encodingConfig,
    withContext: true,
  }),
).toEqualTypeOf<RpcResponseAndContext<EncodingAccounts>>();
// @ts-expect-error Parsed account data cannot be sliced.
await connection.getProgramAccounts(programId, invalidConfig);
// @ts-expect-error Parsed account data cannot be sliced.
await connection.getProgramAccounts(programId, {
  ...invalidConfig,
  withContext: true,
});

expectTypeOf(
  await connection.getParsedProgramAccounts(programId, parsedConfig),
).toEqualTypeOf<ParsedAccounts>();
expectTypeOf(
  await connection.getParsedProgramAccounts(programId, legacyConfig),
).toEqualTypeOf<ParsedAccounts>();
