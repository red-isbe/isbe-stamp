import { createHash } from 'node:crypto'
import type { DocumentHasher } from '../../application/ports/system.js'
import { toSha256Hex, type Sha256Hex } from '../../domain/hash.js'

/** SHA-256 over the complete file bytes, as required by the specification. */
export class NodeSha256Hasher implements DocumentHasher {
    sha256(bytes: Uint8Array): Sha256Hex {
        return toSha256Hex(`0x${createHash('sha256').update(bytes).digest('hex')}`)
    }
}
