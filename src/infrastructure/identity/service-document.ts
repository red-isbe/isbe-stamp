/**
 * The Service DID's document: a free-form JSON object the Service DID Registry stores as an
 * opaque string (getServiceDocument / updateServiceDocument) and a resolver merges into the
 * W3C DID document. Stamp declares one thing in it: the base address of its public
 * endpoint, as a service of type ISBEEvidenceRegistry. A verifier that finds an evidence
 * (whose EvidenceRegistered event names the Service DID) reads that service and asks
 * `<serviceEndpoint>/evidence/<hash>`. Never the URL of a single document.
 */

export const EVIDENCE_SERVICE_TYPE = 'ISBEEvidenceRegistry'
/** Id of the service Stamp adds when the document has none of its type. */
export const EVIDENCE_SERVICE_ID = '#isbe-stamp'
/** Largest document the registry accepts, in UTF-8 bytes (ServiceDocumentTooLarge). */
export const MAX_SERVICE_DOCUMENT_BYTES = 4096

export class ServiceDocumentError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'ServiceDocumentError'
    }
}

type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasEvidenceType(service: unknown): service is JsonObject {
    if (!isObject(service)) return false
    const { type } = service
    return type === EVIDENCE_SERVICE_TYPE || (Array.isArray(type) && type.includes(EVIDENCE_SERVICE_TYPE))
}

/**
 * The evidence endpoint the document declares, read as tolerantly as a resolver does: an
 * empty, unparseable or unexpected document declares none.
 */
export function evidenceEndpointOf(raw: string): string | null {
    if (raw === '') return null
    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch {
        return null
    }
    if (!isObject(parsed) || !Array.isArray(parsed.service)) return null
    const endpoints = parsed.service.filter(hasEvidenceType).map((service) => service.serviceEndpoint)
    const [endpoint] = endpoints
    return endpoints.length === 1 && typeof endpoint === 'string' ? endpoint : null
}

/**
 * The document with the evidence endpoint set to `endpoint`, every other member kept as it
 * is: other services, and any other field of the evidence service itself. Refuses a document
 * it cannot change without losing or guessing something (not a JSON object, `service` not a
 * list, several evidence services, or Stamp's id taken by another service), and one
 * the registry would reject for its size.
 */
export function withEvidenceEndpoint(raw: string, endpoint: string): string {
    let document: JsonObject = {}
    if (raw !== '') {
        let parsed: unknown
        try {
            parsed = JSON.parse(raw)
        } catch {
            parsed = undefined
        }
        if (!isObject(parsed)) throw new ServiceDocumentError('El documento actual del Service DID no es un objeto JSON: actualizarlo lo sustituiría entero')
        document = parsed
    }
    const services = document.service ?? []
    if (!Array.isArray(services)) throw new ServiceDocumentError('El campo service del documento actual no es una lista: actualizarlo lo sustituiría')

    const matching = services.filter(hasEvidenceType)
    let next: unknown[]
    if (matching.length > 1) {
        throw new ServiceDocumentError(`El documento declara ${matching.length} servicios ${EVIDENCE_SERVICE_TYPE}: no se sabe cuál actualizar`)
    } else if (matching.length === 1) {
        next = services.map((service) => (service === matching[0] ? { ...service, serviceEndpoint: endpoint } : service))
    } else {
        if (services.some((service) => isObject(service) && service.id === EVIDENCE_SERVICE_ID)) {
            throw new ServiceDocumentError(`El documento ya tiene un servicio ${EVIDENCE_SERVICE_ID} de otro tipo`)
        }
        next = [...services, { id: EVIDENCE_SERVICE_ID, type: EVIDENCE_SERVICE_TYPE, serviceEndpoint: endpoint }]
    }
    const serialized = JSON.stringify({ ...document, service: next })
    const bytes = new TextEncoder().encode(serialized).length
    if (bytes > MAX_SERVICE_DOCUMENT_BYTES) {
        throw new ServiceDocumentError(`El documento resultante ocupa ${bytes} bytes; el registro acepta como máximo ${MAX_SERVICE_DOCUMENT_BYTES}`)
    }
    return serialized
}
