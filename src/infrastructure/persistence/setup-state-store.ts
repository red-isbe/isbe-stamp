import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { REGISTRATION_MODE } from '../config/env.js'
import { unsignedTransactionSchema } from '../setup/external-transaction.js'

/** How Stamp reaches ISBE, as validated by the setup assistant. */
const accessSchema = z.object({
    rpcUrl: z.string(),
    contractAddress: z.string(),
    /** Chain the RPC served when validated: a later start on another one stops. */
    chainId: z.number().int().positive(),
    validatedAt: z.string(),
})

/** A transaction prepared for someone else to sign, and what happened to it. */
const externalTransactionSchema = z.object({
    unsignedTransaction: unsignedTransactionSchema,
    preparedAt: z.string(),
    /** Known before it is broadcast, so a restart never sends a second one. */
    transactionHash: z.string().nullable(),
    /** Kept so a transaction dropped by the node can be sent again unchanged. */
    signedTransaction: z.string().nullable(),
    sentAt: z.string().nullable(),
    /** Why it did not go through (reverted, or its nonce was used by another one). */
    failure: z.string().nullable(),
})

const registrationSchema = z.preprocess(
    // setup.json written as ISBE Evidence Gateway called the key gatewayAddress.
    (value) => {
        if (typeof value !== 'object' || value === null || !('gatewayAddress' in value) || 'keyAddress' in value) return value
        const { gatewayAddress, ...rest } = value as Record<string, unknown>
        return { ...rest, keyAddress: gatewayAddress }
    },
    externalTransactionSchema.extend({
        label: z.string(),
        expiresAt: z.number().int().nonnegative(),
        /** The Stamp key the registration binds. */
        keyAddress: z.string(),
    }),
)

/** A new service document (the public endpoint) for the controller to sign. */
const serviceDocumentSchema = externalTransactionSchema.extend({
    /** Registry bytes32 of the Service DID it updates. */
    serviceDid: z.string(),
    endpoint: z.string(),
    /** Exactly what updateServiceDocument will store. */
    document: z.string(),
    /** keccak256 of the document read when preparing: a change since then is not overwritten. */
    previousDocumentHash: z.string(),
})

/** The entity and the controller account that authorises Stamp, as last entered. */
const organisationSchema = z.object({
    entityDid: z.string(),
    controllerAddress: z.string(),
})

const stateSchema = z.object({
    version: z.literal(1),
    access: accessSchema.nullable(),
    organisation: organisationSchema.nullable(),
    registration: registrationSchema.nullable(),
    /** A transfer of balance from an organisation account to Stamp. */
    funding: externalTransactionSchema.nullable(),
    /** Service DID chosen in the assistant when the key has several active ones (bytes32). */
    serviceDid: z.string().nullable(),
    /** Last time every check passed and notarization was enabled. */
    completedAt: z.string().nullable(),
    /** Absent in files written before the settings page: nothing prepared. */
    serviceDocument: serviceDocumentSchema.nullable().default(null),
    /**
     * Registration method chosen in the assistant (service-did or role). Null, and absent in
     * files written before the choice existed: Service DID, the default.
     */
    registrationMode: z.enum(REGISTRATION_MODE).nullable().default(null),
})

export type SetupState = z.infer<typeof stateSchema>
export type AccessSettings = z.infer<typeof accessSchema>
export type Organisation = z.infer<typeof organisationSchema>
export type ExternalTransaction = z.infer<typeof externalTransactionSchema>
export type ServiceDocumentUpdate = z.infer<typeof serviceDocumentSchema>

export const EMPTY_SETUP_STATE: SetupState = { version: 1, access: null, organisation: null, registration: null, funding: null, serviceDid: null, completedAt: null, serviceDocument: null, registrationMode: null }

/**
 * Progress of the setup assistant, in the data volume, so it survives restarts and can be
 * resumed at any step. A file that cannot be read stops the assistant instead of starting
 * over, which could prepare a second registration for the same key.
 */
export class FileSetupStateStore {
    constructor(readonly path: string) {}

    async read(): Promise<SetupState> {
        let text: string
        try {
            text = await readFile(this.path, 'utf8')
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_SETUP_STATE
            throw error
        }
        let parsed: unknown
        try {
            parsed = JSON.parse(text)
        } catch {
            parsed = undefined
        }
        const result = stateSchema.safeParse(parsed)
        if (!result.success) throw new Error(`Unreadable setup state ${this.path}: restore it from a backup, or remove it to start the setup again`)
        return result.data
    }

    async save(state: SetupState): Promise<void> {
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
        // Write then rename: a crash never leaves a truncated state behind.
        const temporary = join(dirname(this.path), `.setup.${randomUUID()}.tmp`)
        await writeFile(temporary, `${JSON.stringify(stateSchema.parse(state), null, 2)}\n`, { mode: 0o600 })
        await rename(temporary, this.path)
    }
}
