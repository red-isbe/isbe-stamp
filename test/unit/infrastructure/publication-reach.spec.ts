import { describe, expect, it } from 'vitest'
import type { RegistrationMode } from '../../../src/infrastructure/config/env.js'
import { PUBLICATION_REACH, PublicationReach } from '../../../src/infrastructure/settings/publication-reach.js'

const URL = 'https://evidencias.entidad.example'

function reach(options: { mode?: RegistrationMode | null; publicUrl?: string | null; endpoint?: string | null; serviceDid?: unknown; fails?: boolean } = {}) {
    const calls = { identity: 0 }
    let now = 1_000_000
    const subject = new PublicationReach({
        mode: async () => (options.mode === undefined ? 'service-did' : options.mode),
        publicUrl: () => (options.publicUrl === undefined ? URL : options.publicUrl),
        identity: async () => {
            calls.identity++
            if (options.fails) throw new Error('node down')
            return { serviceDid: options.serviceDid === undefined ? { bytes32: '0x01' } : options.serviceDid, onChainEndpoint: options.endpoint === undefined ? URL : options.endpoint }
        },
        now: () => now,
    })
    return { subject, calls, advance: (ms: number) => (now += ms) }
}

describe('PublicationReach', () => {
    it('GIVEN a Service DID that declares the public URL WHEN asking THEN published files are reachable', async () => {
        expect((await reach().subject.view()).state).toBe(PUBLICATION_REACH.REACHABLE)
    })

    it('GIVEN an authorised account (ROLE) WHEN asking THEN nobody can find the files, without asking the chain', async () => {
        const { subject, calls } = reach({ mode: 'role' })

        expect((await subject.view()).state).toBe(PUBLICATION_REACH.NO_SERVICE_DID)
        expect(calls.identity).toBe(0)
    })

    it('GIVEN no public URL WHEN asking THEN says so', async () => {
        expect((await reach({ publicUrl: null }).subject.view()).state).toBe(PUBLICATION_REACH.NO_PUBLIC_URL)
    })

    it('GIVEN a Service DID that declares another URL or none WHEN asking THEN it is not declared, with what it declares', async () => {
        const other = await reach({ endpoint: 'https://old.example' }).subject.view()

        expect(other).toMatchObject({ state: PUBLICATION_REACH.NOT_DECLARED, declaredUrl: 'https://old.example' })
        expect((await reach({ endpoint: null }).subject.view()).state).toBe(PUBLICATION_REACH.NOT_DECLARED)
    })

    it('GIVEN no Service DID yet WHEN asking THEN nobody can find the files', async () => {
        expect((await reach({ serviceDid: null }).subject.view()).state).toBe(PUBLICATION_REACH.NO_SERVICE_DID)
    })

    it('GIVEN the network fails WHEN asking THEN it is unknown, never reachable, and is asked again next time', async () => {
        const { subject, calls } = reach({ fails: true })

        expect(await subject.view()).toMatchObject({ state: PUBLICATION_REACH.UNKNOWN, detail: 'node down' })
        await subject.view()
        expect(calls.identity).toBe(2)
    })

    it('GIVEN a "not declared" answer WHEN asking again after 15 seconds THEN asks the chain again: the node may have caught up', async () => {
        const { subject, calls, advance } = reach({ endpoint: null })
        await subject.view()
        advance(10_000)
        await subject.view()
        expect(calls.identity).toBe(1)

        advance(6_000)
        await subject.view()

        expect(calls.identity).toBe(2)
    })

    it('GIVEN an answer WHEN asking again within a minute THEN reuses it, until invalidated or expired', async () => {
        const { subject, calls, advance } = reach()
        await subject.view()
        await subject.view()
        expect(calls.identity).toBe(1)

        subject.invalidate()
        await subject.view()
        advance(61_000)
        await subject.view()

        expect(calls.identity).toBe(3)
    })
})
