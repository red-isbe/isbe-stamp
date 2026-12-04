import { REGISTRATION_MODE, type RegistrationMode } from '../config/env.js'

/**
 * Whether a file published by this instance can actually be reached by whoever verifies it.
 * Publishing only marks the file locally: a verifier finds this instance through the
 * ISBEEvidenceRegistry endpoint declared in the Service DID that registered the evidence,
 * so without a Service DID declaring the public URL nobody outside can download it.
 */
export const PUBLICATION_REACH = {
    /** The Service DID declares the configured public URL. */
    REACHABLE: 'reachable',
    /** No Service DID to declare an endpoint in (authorised account, or none configured yet). */
    NO_SERVICE_DID: 'no-service-did',
    /** No public URL configured. */
    NO_PUBLIC_URL: 'no-public-url',
    /** The Service DID declares no endpoint, or another one. */
    NOT_DECLARED: 'not-declared',
    /** The network could not be asked. */
    UNKNOWN: 'unknown',
} as const

export type PublicationReachState = (typeof PUBLICATION_REACH)[keyof typeof PUBLICATION_REACH]

export interface PublicationReachView {
    state: PublicationReachState
    /** Registration method in use; null when it could not be read. */
    mode: RegistrationMode | null
    publicUrl: string | null
    /** Endpoint the Service DID declares on-chain, when it could be read. */
    declaredUrl: string | null
    /** Why it is unknown, when it is. */
    detail: string | null
    checkedAt: string
}

export interface PublicationReachDependencies {
    /** The method saved in the setup state: known without asking the chain. */
    mode(): Promise<RegistrationMode | null>
    publicUrl(): string | null
    /** The Service DID's declaration, as the settings page reads it. */
    identity(): Promise<{ serviceDid: unknown; onChainEndpoint: string | null }>
    now(): number
    /** Told why the answer is unknown, so the operator can find it in the logs. */
    onUnknown?(reason: string): void
}

/**
 * The documents page asks on every load and the answer needs the chain: a positive answer is
 * kept a minute; a negative one only briefly, since right after a declaration is confirmed
 * the node may not reflect it yet.
 */
export const PUBLICATION_REACH_TTL_MS = 60_000
export const PUBLICATION_REACH_NEGATIVE_TTL_MS = 15_000

export class PublicationReach {
    private cached: { key: string; at: number; view: PublicationReachView } | null = null

    constructor(
        private readonly deps: PublicationReachDependencies,
        private readonly ttlMs = PUBLICATION_REACH_TTL_MS,
        private readonly negativeTtlMs = PUBLICATION_REACH_NEGATIVE_TTL_MS
    ) {}

    async view(): Promise<PublicationReachView> {
        const now = this.deps.now()
        const publicUrl = this.deps.publicUrl()
        let mode: RegistrationMode | null
        try {
            mode = await this.deps.mode()
        } catch (error) {
            return this.unknown(null, publicUrl, now, error)
        }
        const result = (state: PublicationReachState, declaredUrl: string | null = null): PublicationReachView => ({ state, mode, publicUrl, declaredUrl, detail: null, checkedAt: new Date(now).toISOString() })
        if (mode === null) return this.unknown(null, publicUrl, now, new Error('Registration method not known yet'))
        if (mode === REGISTRATION_MODE.ROLE) return result(PUBLICATION_REACH.NO_SERVICE_DID)
        if (publicUrl === null) return result(PUBLICATION_REACH.NO_PUBLIC_URL)
        const key = JSON.stringify([mode, publicUrl])
        if (this.cached !== null && this.cached.key === key) {
            const ttl = this.cached.view.state === PUBLICATION_REACH.REACHABLE ? this.ttlMs : this.negativeTtlMs
            if (now - this.cached.at < ttl) return this.cached.view
        }
        let view: PublicationReachView
        try {
            const identity = await this.deps.identity()
            if (identity.serviceDid === null) view = result(PUBLICATION_REACH.NO_SERVICE_DID)
            else view = result(identity.onChainEndpoint === publicUrl ? PUBLICATION_REACH.REACHABLE : PUBLICATION_REACH.NOT_DECLARED, identity.onChainEndpoint)
        } catch (error) {
            // Not cached: the next load asks again.
            return this.unknown(mode, publicUrl, now, error)
        }
        this.cached = { key, at: now, view }
        return view
    }

    private unknown(mode: RegistrationMode | null, publicUrl: string | null, now: number, error: unknown): PublicationReachView {
        const detail = error instanceof Error ? error.message : String(error)
        this.deps.onUnknown?.(detail)
        return { state: PUBLICATION_REACH.UNKNOWN, mode, publicUrl, declaredUrl: null, detail, checkedAt: new Date(now).toISOString() }
    }

    /** After a change of public URL, method or declaration: the next view asks the chain again. */
    invalidate(): void {
        this.cached = null
    }
}
