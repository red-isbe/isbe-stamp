export class InvalidPublicBaseUrlError extends Error {
    constructor(reason: string) {
        super(reason)
        this.name = 'InvalidPublicBaseUrlError'
    }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

function isLoopback(hostname: string): boolean {
    return LOOPBACK_HOSTS.has(hostname) || hostname.endsWith('.localhost')
}

/**
 * The address on the internet where verifiers reach the public endpoint (port 8081 behind
 * the entity's TLS proxy), as it is declared in the Service DID. HTTPS only: plain HTTP is
 * accepted for a loopback host, so the flow can be tried on one machine, never published
 * for real. Returned without a trailing slash: evidence lives at `<url>/evidence/<hash>`.
 */
export function normalizePublicBaseUrl(value: string): string {
    let url: URL
    try {
        url = new URL(value.trim())
    } catch {
        throw new InvalidPublicBaseUrlError('must be a complete URL, for example https://evidence.your-entity.example')
    }
    if (url.username !== '' || url.password !== '') throw new InvalidPublicBaseUrlError('must not carry a user or a password')
    if (url.search !== '' || url.hash !== '') throw new InvalidPublicBaseUrlError('must not carry a query or a fragment')
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
        throw new InvalidPublicBaseUrlError('must use https')
    }
    return url.href.replace(/\/+$/, '')
}

export function isLoopbackUrl(value: string): boolean {
    return isLoopback(new URL(value).hostname)
}
