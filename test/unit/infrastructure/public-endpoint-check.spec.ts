import { describe, expect, it } from 'vitest'
import { ENDPOINT_CHECK, checkPublicEndpoint } from '../../../src/infrastructure/settings/public-endpoint-check.js'

const BASE = 'https://evidence.example'
const SAMPLE = { hash: 'ab'.repeat(32), transactionHash: `0x${'cd'.repeat(32)}` }
const NOW = () => new Date('2026-10-29T12:00:00Z')

function fakeFetch(routes: Record<string, { status: number; body: unknown } | Error>): typeof fetch {
    return (async (input: string | URL | Request) => {
        const route = routes[String(input)]
        if (route === undefined) return new Response('{"error":"not-found"}', { status: 404 })
        if (route instanceof Error) throw route
        return new Response(JSON.stringify(route.body), { status: route.status })
    }) as typeof fetch
}

describe('checkPublicEndpoint', () => {
    it('GIVEN the address answers as Stamp and serves its evidence WHEN checking THEN is ok', async () => {
        const fetchImpl = fakeFetch({
            [`${BASE}/health`]: { status: 200, body: { status: 'ok' } },
            [`${BASE}/evidence/${SAMPLE.hash}`]: { status: 200, body: { transactionHash: SAMPLE.transactionHash } },
        })

        expect(await checkPublicEndpoint(BASE, SAMPLE, fetchImpl, NOW)).toMatchObject({ state: ENDPOINT_CHECK.OK, checkedAt: '2026-10-29T12:00:00.000Z' })
    })

    it('GIVEN nothing answers WHEN checking THEN is unreachable with the cause', async () => {
        const failure = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })

        const check = await checkPublicEndpoint(BASE, SAMPLE, fakeFetch({ [`${BASE}/health`]: failure }), NOW)

        expect(check.state).toBe(ENDPOINT_CHECK.UNREACHABLE)
        expect(check.detail).toContain('ENOTFOUND')
    })

    it('GIVEN something else answers WHEN checking THEN is not Stamp', async () => {
        const check = await checkPublicEndpoint(BASE, null, fakeFetch({ [`${BASE}/health`]: { status: 200, body: { hello: 'world' } } }), NOW)

        expect(check.state).toBe(ENDPOINT_CHECK.NOT_THIS_INSTANCE)
    })

    it('GIVEN another installation behind the address WHEN checking THEN says it does not serve this instance\'s evidence', async () => {
        const fetchImpl = fakeFetch({ [`${BASE}/health`]: { status: 200, body: { status: 'ok' } } })

        expect((await checkPublicEndpoint(BASE, SAMPLE, fetchImpl, NOW)).state).toBe(ENDPOINT_CHECK.NOT_THIS_INSTANCE)
    })
})
