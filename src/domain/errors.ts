export class DomainError extends Error {
    constructor(message: string) {
        super(message)
        this.name = new.target.name
    }
}

export class InvalidHashError extends DomainError {
    constructor(value: string) {
        super(`Invalid SHA-256 hash: ${value}`)
    }
}

export const UNSUPPORTED_DOCUMENT_REASON = {
    ENCRYPTED: 'encrypted',
    UNREADABLE: 'unreadable',
    NO_PAGES: 'no-pages',
} as const

export type UnsupportedDocumentReason =
    (typeof UNSUPPORTED_DOCUMENT_REASON)[keyof typeof UNSUPPORTED_DOCUMENT_REASON]

export class UnsupportedDocumentError extends DomainError {
    constructor(readonly reason: UnsupportedDocumentReason) {
        super(`Unsupported PDF: ${reason}`)
    }
}

export class InvalidTransitionError extends DomainError {
    constructor(from: string, to: string) {
        super(`Invalid registration transition: ${from} -> ${to}`)
    }
}
