/**
 * Maximum over-the-wire size of a Transaction
 *
 * 1280 is IPv6 minimum MTU
 * 40 bytes is the size of the IPv6 header
 * 8 bytes is the size of the fragment header
 */
export const PACKET_DATA_SIZE = 1280 - 40 - 8;

export const VERSION_PREFIX_MASK = 0x7f;

/** Version byte that opens the serialization of a v1 message (SIMD-0385). */
export const V1_MESSAGE_PREFIX = 0x81;

/** Maximum number of required signers a v1 message can carry (SIMD-0385). */
export const V1_MAX_SIGNERS = 12;

/** Maximum number of static account addresses a v1 message can carry (SIMD-0385). */
export const V1_MAX_ACCOUNT_ADDRESSES = 64;

/** Maximum number of top-level instructions a v1 message can carry (SIMD-0385). */
export const V1_MAX_INSTRUCTIONS = 64;

/** Maximum number of account references a single v1 instruction can carry (SIMD-0385). */
export const V1_MAX_ACCOUNTS_PER_INSTRUCTION = 255;

export const SIGNATURE_LENGTH_IN_BYTES = 64;
