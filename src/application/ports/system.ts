import type { Sha256Hex } from '../../domain/hash.js'

export interface DocumentHasher {
    sha256(bytes: Uint8Array): Sha256Hex
}

export interface Clock {
    now(): Date
}

export interface IdGenerator {
    next(): string
}
