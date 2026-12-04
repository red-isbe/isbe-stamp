import { describe, expect, it } from 'vitest'
import {
    EVIDENCE_SERVICE_ID,
    EVIDENCE_SERVICE_TYPE,
    MAX_SERVICE_DOCUMENT_BYTES,
    ServiceDocumentError,
    evidenceEndpointOf,
    withEvidenceEndpoint,
} from '../../../src/infrastructure/identity/service-document.js'

const ENDPOINT = 'https://evidence.example'

describe('withEvidenceEndpoint', () => {
    it('GIVEN an empty document WHEN declaring the endpoint THEN adds only the evidence service', () => {
        expect(JSON.parse(withEvidenceEndpoint('', ENDPOINT))).toEqual({
            service: [{ id: EVIDENCE_SERVICE_ID, type: EVIDENCE_SERVICE_TYPE, serviceEndpoint: ENDPOINT }],
        })
    })

    it('GIVEN other members and services WHEN declaring the endpoint THEN keeps every one of them unchanged and in order', () => {
        const current = JSON.stringify({
            name: 'Entidad, S.A.',
            service: [{ id: '#web', type: 'LinkedDomains', serviceEndpoint: 'https://entity.example' }],
            description: 'ISBE Stamp',
        })

        const next = JSON.parse(withEvidenceEndpoint(current, ENDPOINT))

        expect(Object.keys(next)).toEqual(['name', 'service', 'description'])
        expect(next.name).toBe('Entidad, S.A.')
        expect(next.description).toBe('ISBE Stamp')
        expect(next.service).toEqual([
            { id: '#web', type: 'LinkedDomains', serviceEndpoint: 'https://entity.example' },
            { id: EVIDENCE_SERVICE_ID, type: EVIDENCE_SERVICE_TYPE, serviceEndpoint: ENDPOINT },
        ])
    })

    it('GIVEN an evidence service already declared WHEN changing the endpoint THEN changes only its serviceEndpoint', () => {
        const current = JSON.stringify({ service: [{ id: '#registry', type: [EVIDENCE_SERVICE_TYPE, 'Other'], serviceEndpoint: 'https://old.example', note: 'kept' }] })

        expect(JSON.parse(withEvidenceEndpoint(current, ENDPOINT)).service).toEqual([
            { id: '#registry', type: [EVIDENCE_SERVICE_TYPE, 'Other'], serviceEndpoint: ENDPOINT, note: 'kept' },
        ])
    })

    it.each([
        ['not JSON', 'free text'],
        ['a JSON array', '[1]'],
        ['service not a list', '{"service":{"id":"#x"}}'],
        ['two evidence services', JSON.stringify({ service: [{ type: EVIDENCE_SERVICE_TYPE }, { type: EVIDENCE_SERVICE_TYPE }] })],
        ['Stamp id taken by another type', JSON.stringify({ service: [{ id: EVIDENCE_SERVICE_ID, type: 'Other' }] })],
    ])('GIVEN a document that is %s WHEN declaring the endpoint THEN refuses instead of replacing it', (_, current) => {
        expect(() => withEvidenceEndpoint(current, ENDPOINT)).toThrow(ServiceDocumentError)
    })

    it('GIVEN a document that would exceed the registry limit WHEN declaring the endpoint THEN refuses', () => {
        const current = JSON.stringify({ description: 'x'.repeat(MAX_SERVICE_DOCUMENT_BYTES - 40) })

        expect(() => withEvidenceEndpoint(current, ENDPOINT)).toThrow(/como máximo 4096/)
    })
})

describe('evidenceEndpointOf', () => {
    it.each([
        ['an empty document', '', null],
        ['unparseable text', '{', null],
        ['no evidence service', '{"service":[{"type":"Other","serviceEndpoint":"https://x"}]}', null],
        ['the evidence service', JSON.stringify({ service: [{ type: EVIDENCE_SERVICE_TYPE, serviceEndpoint: ENDPOINT }] }), ENDPOINT],
        ['two evidence services', JSON.stringify({ service: [{ type: EVIDENCE_SERVICE_TYPE, serviceEndpoint: 'a' }, { type: EVIDENCE_SERVICE_TYPE, serviceEndpoint: 'b' }] }), null],
    ])('GIVEN %s WHEN reading the endpoint THEN returns it only when unambiguous', (_, raw, expected) => {
        expect(evidenceEndpointOf(raw)).toBe(expected)
    })

    it('GIVEN the document written by withEvidenceEndpoint WHEN reading it back THEN finds the same endpoint', () => {
        expect(evidenceEndpointOf(withEvidenceEndpoint('{"name":"x"}', ENDPOINT))).toBe(ENDPOINT)
    })
})
