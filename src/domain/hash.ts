import { InvalidHashError } from './errors.js'

declare const sha256HexBrand: unique symbol

/** SHA-256 digest as 0x-prefixed lowercase hex, i.e. the bytes32 sent to the contract. */
export type Sha256Hex = string & { readonly [sha256HexBrand]: true }

const SHA256_HEX_PATTERN = /^0x[0-9a-f]{64}$/
const ZERO_HASH = `0x${'0'.repeat(64)}`

export function toSha256Hex(value: string): Sha256Hex {
    const normalized = value.toLowerCase()
    if (!SHA256_HEX_PATTERN.test(normalized) || normalized === ZERO_HASH) {
        throw new InvalidHashError(value)
    }
    return normalized as Sha256Hex
}

export function isSha256Hex(value: unknown): value is Sha256Hex {
    return (
        typeof value === 'string' &&
        SHA256_HEX_PATTERN.test(value) &&
        value !== ZERO_HASH
    )
}
