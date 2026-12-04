import type { DatabaseSync } from 'node:sqlite'

/**
 * Ordered schema migrations. Index + 1 is the schema version stored in PRAGMA
 * user_version. Never edit a released migration: append a new one, so updating the
 * container upgrades the local record in place.
 */
export const MIGRATIONS: readonly string[] = [
    `
    CREATE TABLE evidence_documents (
        id TEXT PRIMARY KEY,
        file_name TEXT NOT NULL,
        signature_state TEXT NOT NULL,
        stamp_policy TEXT NOT NULL,
        stamp_status TEXT NOT NULL,
        stamp_skip_reason TEXT,
        created_at TEXT NOT NULL
    );

    CREATE TABLE registrations (
        document_id TEXT NOT NULL REFERENCES evidence_documents (id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('original', 'stamped')),
        hash TEXT NOT NULL UNIQUE,
        parent_hash TEXT,
        status TEXT NOT NULL,
        transaction_hash TEXT,
        block_number TEXT,
        registered_at TEXT,
        already_registered INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        published_url TEXT,
        PRIMARY KEY (document_id, kind)
    );

    CREATE INDEX registrations_status ON registrations (status);
    `,
    // Who the evidence is attributed to (spec «Registro local»: DID firmante) and which key
    // signed each transaction. Earlier rows keep NULL: Stamp did not know them then.
    `
    ALTER TABLE evidence_documents ADD COLUMN issuer_did TEXT;
    ALTER TABLE registrations ADD COLUMN signer TEXT;
    `,
    // Retry backoff counts from the last submission. Earlier rows are due at once.
    `
    ALTER TABLE registrations ADD COLUMN last_submitted_at TEXT;
    `,
    // Nonce of the last transaction sent, so a resubmission replaces it instead of adding
    // another one. Earlier rows have none: their next resubmission takes a fresh nonce.
    `
    ALTER TABLE registrations ADD COLUMN nonce INTEGER;
    `,
    // Explicit publication of each file on the public endpoint. Earlier rows stay NULL:
    // private, as every document was before this version.
    `
    ALTER TABLE registrations ADD COLUMN published_at TEXT;
    `,
    // Account the evidence is attributed to when registered with HASH_TIMESTAMP_ROLE and no
    // DID. Its own column, so an account is never stored as a DID. Earlier rows: NULL.
    `
    ALTER TABLE evidence_documents ADD COLUMN issuer_account TEXT;
    `,
]

export function currentSchemaVersion(db: DatabaseSync): number {
    const row = db.prepare('PRAGMA user_version').get() as { user_version: number }
    return row.user_version
}

/** Applies pending migrations, each one atomically. */
export function migrate(db: DatabaseSync): void {
    const current = currentSchemaVersion(db)
    if (current > MIGRATIONS.length) {
        throw new Error(
            `Local record schema v${current} is newer than this instance (v${MIGRATIONS.length}): refusing to downgrade`
        )
    }
    MIGRATIONS.slice(current).forEach((sql, offset) => {
        const version = current + offset + 1
        db.exec('BEGIN')
        try {
            db.exec(sql)
            db.exec(`PRAGMA user_version = ${version}`)
            db.exec('COMMIT')
        } catch (error) {
            db.exec('ROLLBACK')
            throw error
        }
    })
}
