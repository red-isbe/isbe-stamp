import type {
    EvidenceLedger,
    InclusionResult,
    OwnRecord,
    PreviousSubmission,
    SubmittedTransaction,
} from '../../application/ports/evidence-ledger.js'
import type { Sha256Hex } from '../../domain/hash.js'

export const SETUP_INCOMPLETE =
    'Stamp is not ready to register evidence: complete the setup at /setup'

export class SetupIncompleteError extends Error {
    constructor() {
        super(SETUP_INCOMPLETE)
        this.name = 'SetupIncompleteError'
    }
}

/**
 * The ledger the use cases see. Closed until the setup assistant has validated the whole
 * chain (network, contract, Service DID, role, balance); every call fails while closed,
 * so nothing is registered, or attributed to no DID, before Stamp is ready.
 */
export class GatedLedger implements EvidenceLedger {
    private current: EvidenceLedger | null = null

    get issuerDid(): string | null {
        return this.current?.issuerDid ?? null
    }

    get issuerAccount(): string | null {
        return this.current?.issuerAccount ?? null
    }

    get isOpen(): boolean {
        return this.current !== null
    }

    open(ledger: EvidenceLedger): void {
        this.current = ledger
    }

    close(): void {
        this.current = null
    }

    async findOwnRegistration(hash: Sha256Hex): Promise<OwnRecord | null> {
        return this.ledger().findOwnRegistration(hash)
    }

    async submitRegistration(hash: Sha256Hex, parentHash: Sha256Hex | null, replacing: PreviousSubmission | null = null): Promise<SubmittedTransaction> {
        return this.ledger().submitRegistration(hash, parentHash, replacing)
    }

    async awaitInclusion(transactionHash: string, timeoutMs: number): Promise<InclusionResult> {
        return this.ledger().awaitInclusion(transactionHash, timeoutMs)
    }

    private ledger(): EvidenceLedger {
        if (this.current === null) throw new SetupIncompleteError()
        return this.current
    }
}
