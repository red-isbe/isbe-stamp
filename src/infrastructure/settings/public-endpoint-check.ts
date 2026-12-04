export const ENDPOINT_CHECK = {
    /** It answers as this instance, and serves the sample evidence when there is one. */
    OK: 'ok',
    /** Nothing answered: DNS, TLS, firewall or the proxy are not in place. */
    UNREACHABLE: 'unreachable',
    /** Something answered, but not Stamp's public endpoint. */
    NOT_THIS_INSTANCE: 'not-this-instance',
} as const

export type EndpointCheckState = (typeof ENDPOINT_CHECK)[keyof typeof ENDPOINT_CHECK]

export interface EndpointCheck {
    state: EndpointCheckState
    detail: string
    checkedAt: string
}

const TIMEOUT_MS = 5_000

/**
 * Asks the public address what a verifier would ask: `/health`, and the metadata of one
 * evidence this instance registered. It runs from inside Stamp, so it proves the
 * address resolves and answers from here; whether it is reachable from the internet
 * depends on the entity's network, which only an outside request can confirm.
 */
export async function checkPublicEndpoint(
    baseUrl: string,
    sample: { hash: string; transactionHash: string } | null,
    fetchImpl: typeof fetch = fetch,
    now: () => Date = () => new Date()
): Promise<EndpointCheck> {
    const result = (state: EndpointCheckState, detail: string): EndpointCheck => ({ state, detail, checkedAt: now().toISOString() })
    const get = async (path: string): Promise<{ status: number; body: unknown }> => {
        const response = await fetchImpl(`${baseUrl}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })
        let body: unknown = null
        try {
            body = await response.json()
        } catch {
            body = null
        }
        return { status: response.status, body }
    }

    let health
    try {
        health = await get('/health')
    } catch (error) {
        const cause = (error as { cause?: { code?: string } }).cause?.code
        return result(ENDPOINT_CHECK.UNREACHABLE, `${baseUrl} no responde${cause === undefined ? '' : ` (${cause})`}: revisa el DNS, el certificado y el proxy hacia el puerto 8081`)
    }
    if (health.status !== 200 || (health.body as { status?: unknown } | null)?.status !== 'ok') {
        return result(ENDPOINT_CHECK.NOT_THIS_INSTANCE, `${baseUrl}/health responde ${health.status}, no como Stamp: el proxy no apunta al puerto público 8081`)
    }
    if (sample === null) return result(ENDPOINT_CHECK.OK, `${baseUrl} responde como Stamp. Aún no hay evidencias registradas con las que probar más`)
    const evidence = await get(`/evidence/${sample.hash}`).catch(() => null)
    const served = evidence?.status === 200 && (evidence.body as { transactionHash?: unknown } | null)?.transactionHash === sample.transactionHash
    return served
        ? result(ENDPOINT_CHECK.OK, `${baseUrl} responde como Stamp y sirve sus evidencias`)
        : result(ENDPOINT_CHECK.NOT_THIS_INSTANCE, `${baseUrl} responde, pero no sirve las evidencias de esta instancia: el proxy debe apuntar a su puerto público (8081), nunca al 8080 ni a otra instalación`)
}
