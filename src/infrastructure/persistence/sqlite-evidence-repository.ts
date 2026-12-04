import { DatabaseSync } from 'node:sqlite'
import type {
    EvidencePage,
    EvidencePageRequest,
    EvidenceRepository,
} from '../../application/ports/evidence-repository.js'
import {
    REGISTRATION_KIND,
    REGISTRATION_STATUS,
    STAMP_SKIP_REASON,
    STAMP_STATUS,
    UNFINISHED_STATUSES,
    type EvidenceDocument,
    type Registration,
    type RegistrationKind,
} from '../../domain/evidence.js'
import { toSha256Hex, type Sha256Hex } from '../../domain/hash.js'
import {
    PDF_SIGNATURE_STATE,
    STAMP_POLICY,
} from '../../domain/stamp-policy.js'
import { migrate } from './migrations.js'

interface DocumentRow {
    id: string
    file_name: string
    issuer_did: string | null
    issuer_account: string | null
    signature_state: string
    stamp_policy: string
    stamp_status: string
    stamp_skip_reason: string | null
    created_at: string
}

interface RegistrationRow {
    document_id: string
    kind: string
    hash: string
    parent_hash: string | null
    status: string
    transaction_hash: string | null
    nonce: number | null
    block_number: string | null
    registered_at: string | null
    already_registered: number
    attempts: number
    last_submitted_at: string | null
    last_error: string | null
    published_url: string | null
    published_at: string | null
    signer: string | null
}

/** Rejects values that are not part of a const enum: a corrupt record fails loudly. */
function oneOf<T extends string>(allowed: Record<string, T>, value: string, field: string): T {
    const values: readonly string[] = Object.values(allowed)
    if (!values.includes(value)) {
        throw new Error(`Corrupt local record: ${field}=${value}`)
    }
    return value as T
}

/**
 * Local evidence record in a single SQLite file inside the /data volume.
 * Uses node:sqlite (bundled with Node) to avoid native dependencies in the image.
 */
export class SqliteEvidenceRepository implements EvidenceRepository {
    private readonly db: DatabaseSync

    constructor(path: string) {
        this.db = new DatabaseSync(path)
        this.db.exec('PRAGMA journal_mode = WAL')
        this.db.exec('PRAGMA foreign_keys = ON')
        this.db.exec('PRAGMA busy_timeout = 5000')
        migrate(this.db)
    }

    async save(document: EvidenceDocument): Promise<void> {
        this.db.exec('BEGIN IMMEDIATE')
        try {
            this.db
                .prepare(
                    `INSERT INTO evidence_documents
                         (id, file_name, issuer_did, issuer_account, signature_state, stamp_policy, stamp_status, stamp_skip_reason, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT (id) DO UPDATE SET
                         file_name = excluded.file_name,
                         issuer_did = excluded.issuer_did,
                         issuer_account = excluded.issuer_account,
                         signature_state = excluded.signature_state,
                         stamp_policy = excluded.stamp_policy,
                         stamp_status = excluded.stamp_status,
                         stamp_skip_reason = excluded.stamp_skip_reason`
                )
                .run(
                    document.id,
                    document.fileName,
                    document.issuerDid,
                    document.issuerAccount,
                    document.signatureState,
                    document.stampPolicy,
                    document.stampStatus,
                    document.stampSkipReason,
                    document.createdAt.toISOString()
                )
            this.saveRegistration(document.id, document.original)
            if (document.stamped === null) {
                this.db
                    .prepare('DELETE FROM registrations WHERE document_id = ? AND kind = ?')
                    .run(document.id, REGISTRATION_KIND.STAMPED)
            } else {
                this.saveRegistration(document.id, document.stamped)
            }
            this.db.exec('COMMIT')
        } catch (error) {
            this.db.exec('ROLLBACK')
            throw error
        }
    }

    async findByHash(hash: Sha256Hex): Promise<EvidenceDocument | null> {
        const row = this.db
            .prepare('SELECT document_id FROM registrations WHERE hash = ?')
            .get(hash) as { document_id: string } | undefined
        return row === undefined ? null : this.load(row.document_id)
    }

    async findUnfinished(): Promise<EvidenceDocument[]> {
        // Mirrors the domain rule isUnfinished().
        const placeholders = UNFINISHED_STATUSES.map(() => '?').join(', ')
        const rows = this.db
            .prepare(
                `SELECT d.id FROM evidence_documents d
                 JOIN registrations o ON o.document_id = d.id AND o.kind = ?
                 WHERE EXISTS (
                         SELECT 1 FROM registrations r
                         WHERE r.document_id = d.id AND r.status IN (${placeholders}))
                    OR (d.stamp_status = ? AND o.status = ?)
                 ORDER BY d.created_at, d.id`
            )
            .all(
                REGISTRATION_KIND.ORIGINAL,
                ...UNFINISHED_STATUSES,
                STAMP_STATUS.PENDING,
                REGISTRATION_STATUS.REGISTERED
            ) as unknown as Array<{ id: string }>
        return rows.map((row) => this.load(row.id) as EvidenceDocument)
    }

    async list(page: EvidencePageRequest): Promise<EvidencePage> {
        const rows = this.db
            .prepare('SELECT id FROM evidence_documents ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?')
            .all(page.limit, page.offset) as unknown as Array<{ id: string }>
        const { total } = this.db
            .prepare('SELECT COUNT(*) AS total FROM evidence_documents')
            .get() as { total: number }
        return { items: rows.map((row) => this.load(row.id) as EvidenceDocument), total }
    }

    async findPublished(): Promise<EvidenceDocument[]> {
        const rows = this.db
            .prepare(
                `SELECT DISTINCT d.id, d.created_at FROM evidence_documents d
                 JOIN registrations r ON r.document_id = d.id
                 WHERE r.published_at IS NOT NULL
                 ORDER BY d.created_at DESC, d.id DESC`
            )
            .all() as unknown as Array<{ id: string }>
        return rows.map((row) => this.load(row.id) as EvidenceDocument)
    }

    close(): void {
        this.db.close()
    }

    private saveRegistration(documentId: string, registration: Registration): void {
        this.db
            .prepare(
                `INSERT INTO registrations (document_id, kind, hash, parent_hash, status, transaction_hash, nonce,
                     block_number, registered_at, signer, already_registered, attempts, last_submitted_at,
                     last_error, published_url, published_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (document_id, kind) DO UPDATE SET
                     hash = excluded.hash,
                     parent_hash = excluded.parent_hash,
                     status = excluded.status,
                     transaction_hash = excluded.transaction_hash,
                     nonce = excluded.nonce,
                     block_number = excluded.block_number,
                     registered_at = excluded.registered_at,
                     signer = excluded.signer,
                     already_registered = excluded.already_registered,
                     attempts = excluded.attempts,
                     last_submitted_at = excluded.last_submitted_at,
                     last_error = excluded.last_error,
                     published_url = excluded.published_url,
                     published_at = excluded.published_at`
            )
            .run(
                documentId,
                registration.kind,
                registration.hash,
                registration.parentHash,
                registration.status,
                registration.transactionHash,
                registration.nonce,
                registration.inclusion?.blockNumber.toString() ?? null,
                registration.inclusion?.registeredAt.toISOString() ?? null,
                registration.inclusion?.signer ?? null,
                registration.alreadyRegistered ? 1 : 0,
                registration.attempts,
                registration.lastSubmittedAt?.toISOString() ?? null,
                registration.lastError,
                registration.publishedUrl,
                registration.publishedAt?.toISOString() ?? null
            )
    }

    private load(id: string): EvidenceDocument | null {
        const document = this.db
            .prepare('SELECT * FROM evidence_documents WHERE id = ?')
            .get(id) as DocumentRow | undefined
        if (document === undefined) return null
        const registrations = this.db
            .prepare('SELECT * FROM registrations WHERE document_id = ?')
            .all(id) as unknown as RegistrationRow[]
        const byKind = (kind: RegistrationKind) => {
            const row = registrations.find((registration) => registration.kind === kind)
            return row === undefined ? null : toRegistration(row)
        }
        const original = byKind(REGISTRATION_KIND.ORIGINAL)
        if (original === null) {
            throw new Error(`Corrupt local record: document ${id} has no original registration`)
        }
        return {
            id: document.id,
            fileName: document.file_name,
            issuerDid: document.issuer_did,
            issuerAccount: document.issuer_account,
            signatureState: oneOf(PDF_SIGNATURE_STATE, document.signature_state, 'signature_state'),
            stampPolicy: oneOf(STAMP_POLICY, document.stamp_policy, 'stamp_policy'),
            stampStatus: oneOf(STAMP_STATUS, document.stamp_status, 'stamp_status'),
            stampSkipReason:
                document.stamp_skip_reason === null
                    ? null
                    : oneOf(STAMP_SKIP_REASON, document.stamp_skip_reason, 'stamp_skip_reason'),
            original,
            stamped: byKind(REGISTRATION_KIND.STAMPED),
            createdAt: new Date(document.created_at),
        }
    }
}

function toRegistration(row: RegistrationRow): Registration {
    const inclusion =
        row.transaction_hash !== null && row.block_number !== null && row.registered_at !== null
            ? {
                  transactionHash: row.transaction_hash,
                  blockNumber: BigInt(row.block_number),
                  registeredAt: new Date(row.registered_at),
                  signer: row.signer,
              }
            : null
    return {
        kind: oneOf(REGISTRATION_KIND, row.kind, 'kind'),
        hash: toSha256Hex(row.hash),
        parentHash: row.parent_hash === null ? null : toSha256Hex(row.parent_hash),
        status: oneOf(REGISTRATION_STATUS, row.status, 'status'),
        transactionHash: row.transaction_hash,
        nonce: row.nonce,
        inclusion,
        alreadyRegistered: row.already_registered === 1,
        attempts: row.attempts,
        lastSubmittedAt: row.last_submitted_at === null ? null : new Date(row.last_submitted_at),
        lastError: row.last_error,
        publishedUrl: row.published_url,
        publishedAt: row.published_at === null ? null : new Date(row.published_at),
    }
}
