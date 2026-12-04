import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { getAddress } from 'ethers'
import { z } from 'zod'

/** Network, registry and key a Service DID selection belongs to. */
export interface ServiceDidSelectionKey {
    chainId: number
    /** Governance diamond that holds the Service DID Registry. */
    registry: string
    /** Address of Stamp's signing key. */
    wallet: string
}

export interface ServiceDidSelection extends ServiceDidSelectionKey {
    /** Registry bytes32 of the Service DID. */
    serviceDid: string
    /** did:isbe:svc:… at the time it was selected, for people reading the file. */
    text: string
    selectedAt: string
}

const selectionSchema = z.object({
    chainId: z.number().int().positive(),
    registry: z.string(),
    wallet: z.string(),
    serviceDid: z.string().regex(/^0x[0-9a-f]{64}$/),
    text: z.string(),
    selectedAt: z.string(),
})
const fileSchema = z.object({ version: z.literal(1), selections: z.array(selectionSchema) })

function sameKey(selection: ServiceDidSelectionKey, key: ServiceDidSelectionKey): boolean {
    return selection.chainId === key.chainId && getAddress(selection.registry) === getAddress(key.registry) && getAddress(selection.wallet) === getAddress(key.wallet)
}

/**
 * The Service DID Stamp signs as, remembered per network, registry and key, so a
 * restart keeps the same identity even if the key later backs other Service DIDs. A JSON
 * file in the data volume; a file that cannot be read stops Stamp rather than being
 * ignored, since ignoring it could change the identity silently.
 */
export class FileServiceDidSelectionStore {
    constructor(readonly path: string) {}

    async find(key: ServiceDidSelectionKey): Promise<ServiceDidSelection | null> {
        return (await this.readAll()).find((selection) => sameKey(selection, key)) ?? null
    }

    async save(selection: ServiceDidSelection): Promise<void> {
        const selections = [...(await this.readAll()).filter((existing) => !sameKey(existing, selection)), selection]
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
        // Write then rename: a crash never leaves a truncated selection behind.
        const temporary = join(dirname(this.path), `.service-did.${randomUUID()}.tmp`)
        await writeFile(temporary, `${JSON.stringify({ version: 1, selections }, null, 2)}\n`, { mode: 0o600 })
        await rename(temporary, this.path)
    }

    private async readAll(): Promise<ServiceDidSelection[]> {
        let text: string
        try {
            text = await readFile(this.path, 'utf8')
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
            throw error
        }
        let parsed: unknown
        try {
            parsed = JSON.parse(text)
        } catch {
            parsed = undefined
        }
        const result = fileSchema.safeParse(parsed)
        if (!result.success) throw new Error(`Unreadable Service DID selection ${this.path}: restore it, or remove it and set SERVICE_DID`)
        return result.data.selections
    }
}
