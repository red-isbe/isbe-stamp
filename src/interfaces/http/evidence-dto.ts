import {
    REGISTRATION_STATUS,
    isPubliclyDownloadable,
    type EvidenceDocument,
    type Registration,
} from '../../domain/evidence.js'
import type { Sha256Hex } from '../../domain/hash.js'
import type { DocumentInspection } from '../../application/inspect-document.js'
import type { OnChainEvidence } from '../../application/ports/evidence-registry-reader.js'
import type { VerificationReport } from '../../application/verify-evidence.js'

export interface RegistrationDto {
    kind: string
    hash: string
    parentHash: string | null
    status: string
    transactionHash: string | null
    blockNumber: string | null
    registeredAt: string | null
    signer: string | null
    alreadyRegistered: boolean
    attempts: number
    lastError: string | null
    publishedUrl: string | null
    /** When the file was published on the public endpoint; null = private. */
    publishedAt: string | null
}

export interface OperatorEvidenceDto {
    id: string
    fileName: string
    issuerDid: string | null
    /** Account the evidence is attributed to in role mode; null with a DID. */
    issuerAccount: string | null
    signatureState: string
    stampPolicy: string
    stampStatus: string
    stampSkipReason: string | null
    createdAt: string
    original: RegistrationDto
    stamped: RegistrationDto | null
}

/** What anyone may learn about a hash: on-chain facts only, never local metadata. */
export interface PublicEvidenceDto {
    hash: string
    kind: string
    parentHash: string | null
    transactionHash: string
    blockNumber: string
    registeredAt: string
    /** Entity DID the evidence is attributed to on-chain; null when the contract has none. */
    issuerDid: string | null
    /**
     * Account the evidence is attributed to on-chain, when registered with HASH_TIMESTAMP_ROLE
     * and no DID; null otherwise. Never set together with issuerDid.
     */
    issuerAccount: string | null
    /** Address that signed the registering transaction. */
    signer: string | null
    /**
     * Download link only when the entity published this exact file; null otherwise, which
     * says nothing about whether Stamp keeps it.
     */
    documentUrl: string | null
}

/** An on-chain record as JSON: bigint as decimal string, dates in ISO 8601. */
function onChainDto(record: OnChainEvidence) {
    return {
        /** did (entity DID, via a Service DID) or account (HASH_TIMESTAMP_ROLE, no DID). */
        ownerKind: record.ownerKind,
        did: record.did,
        didBytes32: record.didBytes32,
        account: record.account,
        signer: record.signer,
        blockNumber: record.blockNumber.toString(),
        registeredAt: record.registeredAt.toISOString(),
        parentHash: record.parentHash,
        transactionHash: record.transactionHash,
        serviceDid: record.serviceDid,
    }
}

export function toVerificationDto(report: VerificationReport) {
    return {
        hash: report.hash,
        total: report.total,
        pageIndex: report.pageIndex,
        pageLength: report.pageLength,
        records: report.records.map((record) => ({
            ...onChainDto(record),
            own: record.own,
            parent: record.parent === null ? null : { hash: record.parent.hash, record: record.parent.record === null ? null : onChainDto(record.parent.record) },
        })),
        local: report.local,
    }
}

export function toInspectionDto(inspection: DocumentInspection) {
    const { own } = inspection
    return {
        ...inspection,
        local: inspection.local === null ? null : { ...inspection.local, createdAt: inspection.local.createdAt.toISOString() },
        // undefined (could not check) becomes the explicit `ownChecked: false`.
        ownChecked: own !== undefined,
        own:
            own === undefined || own === null
                ? null
                : {
                      transactionHash: own.transactionHash,
                      blockNumber: own.blockNumber.toString(),
                      registeredAt: own.registeredAt.toISOString(),
                      signer: own.signer,
                      parentHash: own.parentHash ?? null,
                  },
    }
}

/** Where the public endpoint serves a published file, relative to its base address. */
export function publicDocumentPath(hash: Sha256Hex): string {
    return `/evidence/${hash}/pdf`
}

function registrationDto(registration: Registration): RegistrationDto {
    return {
        kind: registration.kind,
        hash: registration.hash,
        parentHash: registration.parentHash,
        status: registration.status,
        transactionHash: registration.transactionHash,
        // bigint is not JSON-serializable; decimal string keeps full precision.
        blockNumber: registration.inclusion?.blockNumber.toString() ?? null,
        registeredAt: registration.inclusion?.registeredAt.toISOString() ?? null,
        signer: registration.inclusion?.signer ?? null,
        alreadyRegistered: registration.alreadyRegistered,
        attempts: registration.attempts,
        lastError: registration.lastError,
        publishedUrl: registration.publishedUrl,
        publishedAt: registration.publishedAt?.toISOString() ?? null,
    }
}

export function toOperatorDto(document: EvidenceDocument): OperatorEvidenceDto {
    return {
        id: document.id,
        fileName: document.fileName,
        issuerDid: document.issuerDid,
        issuerAccount: document.issuerAccount,
        signatureState: document.signatureState,
        stampPolicy: document.stampPolicy,
        stampStatus: document.stampStatus,
        stampSkipReason: document.stampSkipReason,
        createdAt: document.createdAt.toISOString(),
        original: registrationDto(document.original),
        stamped: document.stamped === null ? null : registrationDto(document.stamped),
    }
}

/**
 * Null unless the registration for this exact hash is confirmed on-chain. `publicBaseUrl`
 * makes the download link absolute; without it the link is relative to the endpoint.
 */
export function toPublicDto(document: EvidenceDocument, hash: Sha256Hex, publicBaseUrl: string | null = null): PublicEvidenceDto | null {
    const registration = document.original.hash === hash ? document.original : document.stamped
    if (
        registration === null ||
        registration.hash !== hash ||
        registration.status !== REGISTRATION_STATUS.REGISTERED ||
        registration.inclusion === null
    ) {
        return null
    }
    return {
        hash: registration.hash,
        kind: registration.kind,
        parentHash: registration.parentHash,
        transactionHash: registration.inclusion.transactionHash,
        blockNumber: registration.inclusion.blockNumber.toString(),
        registeredAt: registration.inclusion.registeredAt.toISOString(),
        issuerDid: document.issuerDid,
        issuerAccount: document.issuerAccount,
        signer: registration.inclusion.signer,
        documentUrl: isPubliclyDownloadable(registration) ? `${publicBaseUrl ?? ''}${publicDocumentPath(registration.hash)}` : null,
    }
}
