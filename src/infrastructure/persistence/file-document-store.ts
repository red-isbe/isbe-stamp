import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DocumentStore } from '../../application/ports/document-store.js'
import type { Sha256Hex } from '../../domain/hash.js'

/**
 * Stores each PDF as <dir>/<hash>.pdf. The file name is the validated SHA-256 hash, so
 * no user-controlled text ever reaches the filesystem path.
 */
export class FileDocumentStore implements DocumentStore {
    constructor(private readonly directory: string) {}

    async save(hash: Sha256Hex, pdf: Uint8Array): Promise<void> {
        await mkdir(this.directory, { recursive: true, mode: 0o700 })
        // Write then rename: a crash never leaves a truncated document behind.
        const temporary = join(this.directory, `.${hash}.${randomUUID()}.tmp`)
        await writeFile(temporary, pdf, { mode: 0o600 })
        await rename(temporary, this.path(hash))
    }

    async load(hash: Sha256Hex): Promise<Uint8Array | null> {
        try {
            return new Uint8Array(await readFile(this.path(hash)))
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
            throw error
        }
    }

    private path(hash: Sha256Hex): string {
        return join(this.directory, `${hash}.pdf`)
    }
}
