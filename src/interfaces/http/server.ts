import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import Fastify, {
    type FastifyError,
    type FastifyInstance,
    type FastifyReply,
    type FastifyRequest,
} from 'fastify'
import { z } from 'zod'
import type { EvidencePage, EvidencePageRequest } from '../../application/ports/evidence-repository.js'
import type { DocumentInspection } from '../../application/inspect-document.js'
import {
    PriorStampDetectedError,
    REGISTER_EVIDENCE_WARNING,
    STAMP_MODE,
    type RegisterEvidenceInput,
    type RegisterEvidenceOutput,
} from '../../application/register-evidence.js'
import { DEFAULT_VERIFY_PAGE_LENGTH, type VerificationReport } from '../../application/verify-evidence.js'
import {
    RETRY_FAILED_OUTCOME,
    type RetryFailedResult,
} from '../../application/retry-failed-registration.js'
import { PUBLICATION_OUTCOME, type SetPublicationResult } from '../../application/set-publication.js'
import { isPubliclyDownloadable, isStampedPdfAvailable, type EvidenceDocument } from '../../domain/evidence.js'
import { InvalidHashError, UnsupportedDocumentError } from '../../domain/errors.js'
import { isSha256Hex, type Sha256Hex } from '../../domain/hash.js'
import { LOG_LEVEL, type LogLevel } from '../../infrastructure/config/env.js'
import { publicDocumentPath, toInspectionDto, toOperatorDto, toPublicDto, toVerificationDto } from './evidence-dto.js'

export const HEALTH_STATUS = {
    OK: 'ok',
} as const

export const ERROR_CODE = {
    UNAUTHORIZED: 'unauthorized',
    INVALID_HASH: 'invalid-hash',
    INVALID_FILE_NAME: 'invalid-file-name',
    INVALID_PAGE: 'invalid-page',
    NOT_A_PDF: 'not-a-pdf',
    UNSUPPORTED_DOCUMENT: 'unsupported-document',
    NOT_FOUND: 'not-found',
    NOT_FAILED: 'not-failed',
    /** The stamped PDF exists but its hash is not confirmed on-chain yet. */
    STAMPED_NOT_REGISTERED: 'stamped-not-registered',
    /** Registration is blocked until the setup assistant has validated everything. */
    SETUP_INCOMPLETE: 'setup-incomplete',
    /** The setup assistant refused the input; `message` says why. */
    SETUP_INVALID: 'setup-invalid',
    /** The setup assistant could not reach ISBE; `message` says why. */
    SETUP_FAILED: 'setup-failed',
    /** Only a file whose own hash is confirmed on-chain can be published. */
    NOT_REGISTERED: 'not-registered',
    /** The file is no longer in Stamp's store. */
    DOCUMENT_MISSING: 'document-missing',
    INVALID_PUBLICATION: 'invalid-publication',
    /** The settings page refused the input; `message` says why. */
    SETTINGS_INVALID: 'settings-invalid',
    /** The PDF already carries an ISBE stamp: the operator chooses `stampMode`. */
    PRIOR_STAMP_DETECTED: 'prior-stamp-detected',
    INVALID_STAMP_MODE: 'invalid-stamp-mode',
    /** No ISBE access configured, or the node could not be reached: `message` says why. */
    NOT_CONNECTED: 'not-connected',
    INTERNAL: 'internal-error',
} as const

export interface LogDestination {
    write(chunk: string): void
}

/** Application operations exposed over HTTP; the composition root wires them. */
export interface HttpServices {
    registerEvidence(input: RegisterEvidenceInput): Promise<RegisterEvidenceOutput>
    retryFailed(hash: Sha256Hex): Promise<RetryFailedResult>
    findEvidence(hash: Sha256Hex): Promise<EvidenceDocument | null>
    listEvidence(page: EvidencePageRequest): Promise<EvidencePage>
    loadDocument(hash: Sha256Hex): Promise<Uint8Array | null>
    /** Publishes or withdraws one file (original or stamped) on the public endpoint. */
    setPublication(hash: Sha256Hex, published: boolean): Promise<SetPublicationResult>
    listPublished(): Promise<EvidenceDocument[]>
    /** False until the setup assistant opened the ledger: uploads and retries are refused. */
    isReady(): boolean
    /** SHA-256 of the exact bytes, as registered: nothing is normalised before hashing. */
    hash(pdf: Uint8Array): Sha256Hex
    /** Read-only pre-check of a PDF before registering it (spec H10). */
    inspectDocument(pdf: Uint8Array): Promise<DocumentInspection>
    /** Every entity's record of a hash, paged; works without signing access. */
    verify(hash: Sha256Hex, pageIndex: number, pageLength: number): Promise<VerificationReport>
    /**
     * Whether published files can be reached by verifiers: they find this instance through
     * the public URL declared in its Service DID.
     */
    publicationReach(): Promise<unknown>
    /** Last connection status the setup checks computed, without asking the chain. */
    connection(): {
        ready: boolean
        completedAt: string | null
        checkedAt: string
        checks: unknown[]
        /** service-did or role (REGISTRATION_MODE). */
        mode: string
        entityDid: string | null
        /** Role mode: the account the records are attributed to; null with a Service DID. */
        account: string | null
        serviceDid: string | null
        chainId: number | null
        /** Stamp balance and cost of one document (original and stamped copy), in tokens. */
        balance: string | null
        costPerDocument: string | null
    } | null
}

/**
 * The settings page (/settings) as the HTTP layer sees it. Errors whose name is
 * SettingsInputError are the operator's to fix (400).
 */
export interface SettingsServices {
    stamp(): unknown
    setStampPosition(position: unknown): Promise<unknown>
    setStampLogo(image: Uint8Array): Promise<unknown>
    removeStampLogo(): Promise<unknown>
    /** The logo in use, to show it; null without one. */
    stampLogo(): { format: string; bytes: Uint8Array } | null
    /** A sample document stamped with the current settings, or with `position` instead. */
    stampPreview(position: string | undefined): Promise<Uint8Array>
    publicEndpoint(): unknown
    setPublicBaseUrl(url: unknown): Promise<unknown>
    checkPublicEndpoint(): Promise<unknown>
}

/**
 * The setup assistant (/setup) as the HTTP layer sees it. Every operation answers the full
 * status. Errors whose name is SetupInputError are the operator's to fix (400).
 */
export interface SetupServices {
    status(): Promise<unknown>
    saveAccess(input: Record<string, unknown>): Promise<unknown>
    prepareRegistration(input: Record<string, unknown>): Promise<unknown>
    submitRegistration(signedTransaction: unknown): Promise<unknown>
    cancelRegistration(): Promise<unknown>
    chooseServiceDid(serviceDid: unknown): Promise<unknown>
    /** service-did or role: how Stamp is authorised from now on. */
    setRegistrationMode(mode: unknown): Promise<unknown>
    prepareFunding(input: Record<string, unknown>): Promise<unknown>
    submitFunding(signedTransaction: unknown): Promise<unknown>
    cancelFunding(): Promise<unknown>
    serviceIdentity(): Promise<unknown>
    prepareServiceDocument(input: Record<string, unknown>): Promise<unknown>
    submitServiceDocument(signedTransaction: unknown): Promise<unknown>
    cancelServiceDocument(): Promise<unknown>
}

export interface ServerLogging {
    logLevel: LogLevel
    /** Defaults to stdout; tests pass their own sink. */
    logDestination?: LogDestination
    /** Applied to every log line before it is written, to mask secrets such as the RPC URL. */
    redact?: (line: string) => string
}

export interface PublicServerOptions extends ServerLogging {
    findEvidence(hash: Sha256Hex): Promise<EvidenceDocument | null>
    /** Only ever called for a file the entity published. */
    loadDocument(hash: Sha256Hex): Promise<Uint8Array | null>
    /** Public address of this endpoint, to make download links absolute; null if unknown. */
    publicBaseUrl(): string | null
}

/** Settings the operator UI needs; none of them is secret. */
export interface UiSettings {
    /** Read on every request: it depends on the ISBE network, known once the setup has run. */
    verificationBaseUrl(): string
    /** Explorer URL with a {tx} placeholder, or null when there is no explorer. */
    explorerTxUrl: string | null
}

export interface OperatorServerOptions extends ServerLogging {
    operatorToken: string
    maxUploadBytes: number
    services: HttpServices
    setup: SetupServices
    settings: SettingsServices
    ui: UiSettings
    /** Directory with index.html, app.js and styles.css. */
    uiDirectory: string
}

export interface HealthResponse {
    status: typeof HEALTH_STATUS.OK
}

interface HashParams {
    hash: string
}

interface PreviewQuery {
    position?: string
}

interface UploadQuery {
    fileName?: string
    stampMode?: string
}

interface VerifyQuery {
    page?: string
    pageLength?: string
}

const verifyPageSchema = z.object({
    page: z.coerce.number().int().min(0).max(1_000_000).default(0),
    pageLength: z.coerce.number().int().min(1).max(50).default(DEFAULT_VERIFY_PAGE_LENGTH),
})

const stampModeSchema = z.enum([STAMP_MODE.AUTO, STAMP_MODE.ADD_ANOTHER, STAMP_MODE.KEEP_EXISTING]).default(STAMP_MODE.AUTO)

interface ListQuery {
    limit?: string
    offset?: string
}

// A PDF header may appear anywhere in the first 1024 bytes (ISO 32000-1 §7.5.2 note).
const PDF_HEADER_WINDOW = 1024
const PDF_MAGIC = Buffer.from('%PDF-')

const fileNameSchema = z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine((name) => !/[\u0000-\u001f\u007f]/.test(name), { error: 'control characters' })

const pageSchema = z.object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
})

// The UI only loads its own files: no inline script, no third-party origin, no framing.
const SECURITY_HEADERS = {
    'content-security-policy':
        // blob: only for what the page itself fetched: the logo and the stamp preview PDF.
        // font-src: Inter, served from here like everything else.
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; frame-src blob:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
}

const UI_FILES = [
    { route: '/', file: 'index.html', type: 'text/html; charset=utf-8' },
    { route: '/ui/app.js', file: 'app.js', type: 'text/javascript; charset=utf-8' },
    { route: '/ui/styles.css', file: 'styles.css', type: 'text/css; charset=utf-8' },
    { route: '/setup', file: 'setup.html', type: 'text/html; charset=utf-8' },
    { route: '/ui/setup.js', file: 'setup.js', type: 'text/javascript; charset=utf-8' },
    { route: '/settings', file: 'settings.html', type: 'text/html; charset=utf-8' },
    { route: '/ui/settings.js', file: 'settings.js', type: 'text/javascript; charset=utf-8' },
    { route: '/ui/shell.js', file: 'shell.js', type: 'text/javascript; charset=utf-8' },
    { route: '/ui/authorization.js', file: 'authorization.js', type: 'text/javascript; charset=utf-8' },
    { route: '/ui/funding.js', file: 'funding.js', type: 'text/javascript; charset=utf-8' },
    { route: '/ui/i18n.js', file: 'i18n.js', type: 'text/javascript; charset=utf-8' },
    { route: '/ui/i18n-en.js', file: 'i18n-en.js', type: 'text/javascript; charset=utf-8' },
    { route: '/ui/i18n-en-server.js', file: 'i18n-en-server.js', type: 'text/javascript; charset=utf-8' },
    // ISBE brand: logos, institutional logos, the official arrow and the Inter typeface.
    ...[
        'isbe-rgb-pos.svg',
        'isbe-rgb-neg.svg',
        'isotipo-rgb-pos.svg', // favicon
        'alastria-color.svg',
        'flecha-negro.svg',
    ].map((name) => ({ route: `/ui/brand/${name}`, file: `brand/${name}`, type: 'image/svg+xml' })),
    { route: '/ui/fonts/inter-latin.woff2', file: 'fonts/inter-latin.woff2', type: 'font/woff2' },
    { route: '/ui/fonts/inter-latin-ext.woff2', file: 'fonts/inter-latin-ext.woff2', type: 'font/woff2' },
] as const

const LOGO_TYPE: Record<string, string> = { png: 'image/png', jpeg: 'image/jpeg' }

const publicationSchema = z.object({ published: z.boolean() })

/**
 * Public side, exposed to the internet and declared in the DID document
 * (ISBEEvidenceRegistry). It has no operator route at all, not even a protected one.
 */
export function buildPublicServer(options: PublicServerOptions): FastifyInstance {
    const app = createApp(options, 1024)
    app.addHook('onSend', async (_request, reply, payload) => {
        reply.header('x-content-type-options', 'nosniff')
        return payload
    })
    app.get<{ Params: HashParams }>('/evidence/:hash', async (request, reply) => {
        const hash = parseHash(request.params.hash)
        const document = await options.findEvidence(hash)
        const dto = document === null ? null : toPublicDto(document, hash, options.publicBaseUrl())
        if (dto === null) return reply.code(404).send({ error: ERROR_CODE.NOT_FOUND })
        return dto
    })
    // Only a file the entity published, by its own hash: a private file answers exactly as
    // an unknown one, and publishing one file never exposes the other.
    app.get<{ Params: HashParams }>('/evidence/:hash/pdf', async (request, reply) => {
        const hash = parseHash(request.params.hash)
        const document = await options.findEvidence(hash)
        const registration = document === null ? null : document.original.hash === hash ? document.original : document.stamped
        if (registration?.hash !== hash || !isPubliclyDownloadable(registration)) return reply.code(404).send({ error: ERROR_CODE.NOT_FOUND })
        const pdf = await options.loadDocument(hash)
        if (pdf === null) return reply.code(404).send({ error: ERROR_CODE.NOT_FOUND })
        return reply
            .type('application/pdf')
            .header('content-disposition', `attachment; filename="${hash}.pdf"`)
            // A withdrawn file must not live on in a cache.
            .header('cache-control', 'no-store')
            .send(Buffer.from(pdf))
    })
    return app
}

/** Operator side: UI and API to upload, inspect, download and retry. Internal network only. */
export function buildOperatorServer(options: OperatorServerOptions): FastifyInstance {
    const app = createApp(options, options.maxUploadBytes)
    const { services } = options

    app.addHook('onSend', async (_request, reply, payload) => {
        reply.headers(SECURITY_HEADERS)
        return payload
    })
    // octet-stream: verification accepts any file, hashed exactly as received.
    app.addContentTypeParser(['application/pdf', 'image/png', 'image/jpeg', 'application/octet-stream'], { parseAs: 'buffer' }, (_request, body, done) =>
        done(null, body)
    )

    for (const { route, file, type } of UI_FILES) {
        const content = readFileSync(join(options.uiDirectory, file))
        app.get(route, async (_request, reply) => reply.type(type).send(content))
    }

    app.register(
        async (operator) => {
            operator.addHook('onRequest', operatorAuth(options.operatorToken))

            operator.get('/config', async (): Promise<{ verificationBaseUrl: string; explorerTxUrl: string | null; ready: boolean; publicBaseUrl: string | null }> => ({
                verificationBaseUrl: options.ui.verificationBaseUrl(),
                explorerTxUrl: options.ui.explorerTxUrl,
                ready: services.isReady(),
                publicBaseUrl: (options.settings.publicEndpoint() as { url: string | null }).url,
            }))

            operator.get<{ Querystring: ListQuery }>('/evidence', async (request, reply) => {
                const page = pageSchema.safeParse(request.query)
                if (!page.success) return reply.code(400).send({ error: ERROR_CODE.INVALID_PAGE })
                const { items, total } = await services.listEvidence(page.data)
                return { items: items.map(toOperatorDto), total, ...page.data }
            })

            operator.post<{ Querystring: UploadQuery }>('/evidence', async (request, reply) => {
                if (!services.isReady()) return reply.code(503).send({ error: ERROR_CODE.SETUP_INCOMPLETE })
                const fileName = fileNameSchema.safeParse(request.query.fileName ?? 'document.pdf')
                if (!fileName.success) {
                    return reply.code(400).send({ error: ERROR_CODE.INVALID_FILE_NAME })
                }
                const stampMode = stampModeSchema.safeParse(request.query.stampMode)
                if (!stampMode.success) return reply.code(400).send({ error: ERROR_CODE.INVALID_STAMP_MODE })
                const pdf = request.body
                if (!(pdf instanceof Buffer) || !hasPdfHeader(pdf)) {
                    return reply.code(415).send({ error: ERROR_CODE.NOT_A_PDF })
                }

                let result: RegisterEvidenceOutput
                try {
                    result = await services.registerEvidence({
                        fileName: fileName.data,
                        pdf: new Uint8Array(pdf),
                        stampMode: stampMode.data,
                    })
                } catch (error) {
                    // Nothing stored or sent: the operator decides and uploads again with stampMode.
                    if (error instanceof PriorStampDetectedError) return reply.code(409).send({ error: ERROR_CODE.PRIOR_STAMP_DETECTED, markers: error.markers })
                    throw error
                }
                const alreadyProcessed = result.warnings.includes(
                    REGISTER_EVIDENCE_WARNING.ALREADY_PROCESSED
                )
                const { document } = result
                return reply.code(alreadyProcessed ? 200 : 201).send({
                    evidence: toOperatorDto(document),
                    warnings: result.warnings,
                    stampedPdfPath:
                        isStampedPdfAvailable(document) && document.stamped !== null
                            ? `/operator/evidence/${document.stamped.hash}/pdf`
                            : null,
                })
            })

            // Pre-check before registering: hash, own and other entities' records, prior stamps.
            // Read-only, so it also answers while the setup is incomplete.
            operator.post('/evidence/inspect', async (request, reply) => {
                const pdf = request.body
                if (!(pdf instanceof Buffer) || !hasPdfHeader(pdf)) return reply.code(415).send({ error: ERROR_CODE.NOT_A_PDF })
                return toInspectionDto(await services.inspectDocument(new Uint8Array(pdf)))
            })

            // Verification by file: the SHA-256 of the exact bytes received, never a re-saved copy.
            operator.post<{ Querystring: VerifyQuery }>('/verify', async (request, reply) => {
                const page = verifyPageSchema.safeParse(request.query)
                if (!page.success) return reply.code(400).send({ error: ERROR_CODE.INVALID_PAGE })
                const body = request.body
                if (!(body instanceof Buffer) || body.length === 0) return reply.code(415).send({ error: ERROR_CODE.NOT_A_PDF })
                return verifyOrExplain(reply, services.hash(new Uint8Array(body)), page.data)
            })

            operator.get<{ Params: HashParams; Querystring: VerifyQuery }>('/verify/:hash', async (request, reply) => {
                const page = verifyPageSchema.safeParse(request.query)
                if (!page.success) return reply.code(400).send({ error: ERROR_CODE.INVALID_PAGE })
                return verifyOrExplain(reply, parseHash(request.params.hash), page.data)
            })

            operator.get('/connection', async () => ({ ready: services.isReady(), connection: services.connection() }))
            operator.get('/publication-reach', async () => services.publicationReach())

            operator.post<{ Params: HashParams }>('/evidence/:hash/retry', async (request, reply) => {
                if (!services.isReady()) return reply.code(503).send({ error: ERROR_CODE.SETUP_INCOMPLETE })
                const result = await services.retryFailed(parseHash(request.params.hash))
                switch (result.outcome) {
                    case RETRY_FAILED_OUTCOME.NOT_FOUND:
                        return reply.code(404).send({ error: ERROR_CODE.NOT_FOUND })
                    case RETRY_FAILED_OUTCOME.NOT_FAILED:
                        return reply.code(409).send({ error: ERROR_CODE.NOT_FAILED })
                    case RETRY_FAILED_OUTCOME.RETRIED:
                        return toOperatorDto(result.document as EvidenceDocument)
                }
            })

            operator.get<{ Params: HashParams }>('/evidence/:hash', async (request, reply) => {
                const document = await services.findEvidence(parseHash(request.params.hash))
                if (document === null) return reply.code(404).send({ error: ERROR_CODE.NOT_FOUND })
                return toOperatorDto(document)
            })

            operator.put<{ Params: HashParams }>('/evidence/:hash/publication', async (request, reply) => {
                const hash = parseHash(request.params.hash)
                const body = publicationSchema.safeParse(request.body)
                if (!body.success) return reply.code(400).send({ error: ERROR_CODE.INVALID_PUBLICATION })
                const result = await services.setPublication(hash, body.data.published)
                switch (result.outcome) {
                    case PUBLICATION_OUTCOME.NOT_FOUND:
                        return reply.code(404).send({ error: ERROR_CODE.NOT_FOUND })
                    case PUBLICATION_OUTCOME.NOT_REGISTERED:
                        return reply.code(409).send({ error: ERROR_CODE.NOT_REGISTERED })
                    case PUBLICATION_OUTCOME.DOCUMENT_MISSING:
                        return reply.code(409).send({ error: ERROR_CODE.DOCUMENT_MISSING })
                    case PUBLICATION_OUTCOME.UPDATED:
                        return toOperatorDto(result.document as EvidenceDocument)
                }
            })

            operator.get('/publications', async () => {
                const items = await services.listPublished()
                const base = (options.settings.publicEndpoint() as { url: string | null }).url
                return {
                    items: items.map((document) => ({
                        ...toOperatorDto(document),
                        // Where third parties download each published file, as the public endpoint links it.
                        publicLinks: [document.original, document.stamped]
                            .filter((registration) => isPubliclyDownloadable(registration))
                            .map((registration) => ({ hash: registration?.hash, url: `${base ?? ''}${publicDocumentPath(registration?.hash as Sha256Hex)}` })),
                    })),
                    publicBaseUrl: base,
                }
            })

            operator.get<{ Params: HashParams }>('/evidence/:hash/pdf', async (request, reply) => {
                const hash = parseHash(request.params.hash)
                const document = await services.findEvidence(hash)
                if (document?.stamped?.hash === hash && !isStampedPdfAvailable(document)) {
                    return reply.code(409).send({ error: ERROR_CODE.STAMPED_NOT_REGISTERED })
                }
                const pdf = await services.loadDocument(hash)
                if (pdf === null) return reply.code(404).send({ error: ERROR_CODE.NOT_FOUND })
                return reply
                    .type('application/pdf')
                    .header('content-disposition', `attachment; filename="${hash}.pdf"`)
                    .send(Buffer.from(pdf))
            })
        },
        { prefix: '/operator' }
    )

    /** A node that cannot be reached is not an internal error: the page says what to fix. */
    async function verifyOrExplain(reply: FastifyReply, hash: Sha256Hex, page: { page: number; pageLength: number }) {
        try {
            return toVerificationDto(await services.verify(hash, page.page, page.pageLength))
        } catch (error) {
            const message = (options.redact ?? ((text: string) => text))(error instanceof Error ? error.message : String(error))
            return reply.code(503).send({ error: ERROR_CODE.NOT_CONNECTED, message, hash })
        }
    }

    app.register(
        async (settingsApi) => {
            settingsApi.addHook('onRequest', operatorAuth(options.operatorToken))
            const { settings } = options
            const mask = options.redact ?? ((text: string) => text)
            const answer = async (reply: FastifyReply, operation: () => Promise<unknown>) => {
                try {
                    return await operation()
                } catch (error) {
                    if (error instanceof Error && error.name === 'SettingsInputError') return reply.code(400).send({ error: ERROR_CODE.SETTINGS_INVALID, message: mask(error.message) })
                    throw error
                }
            }
            const body = (request: FastifyRequest): Record<string, unknown> =>
                typeof request.body === 'object' && request.body !== null && !(request.body instanceof Buffer) ? (request.body as Record<string, unknown>) : {}

            settingsApi.get('/stamp', async () => settings.stamp())
            settingsApi.put('/stamp', (request, reply) => answer(reply, () => settings.setStampPosition(body(request).position)))
            settingsApi.put('/stamp/logo', (request, reply) => {
                if (!(request.body instanceof Buffer)) return reply.code(415).send({ error: ERROR_CODE.SETTINGS_INVALID, message: 'Envía la imagen como image/png o image/jpeg' })
                return answer(reply, () => settings.setStampLogo(new Uint8Array(request.body as Buffer)))
            })
            settingsApi.delete('/stamp/logo', (_request, reply) => answer(reply, () => settings.removeStampLogo()))
            settingsApi.get('/stamp/logo', async (_request, reply) => {
                const logo = settings.stampLogo()
                if (logo === null) return reply.code(404).send({ error: ERROR_CODE.NOT_FOUND })
                return reply.type(LOGO_TYPE[logo.format] ?? 'application/octet-stream').header('cache-control', 'no-store').send(Buffer.from(logo.bytes))
            })
            settingsApi.get<{ Querystring: PreviewQuery }>('/stamp/preview', (request, reply) =>
                answer(reply, async () => {
                    const pdf = await settings.stampPreview(request.query.position)
                    return reply.type('application/pdf').header('content-disposition', 'inline; filename="vista-previa-sello.pdf"').header('cache-control', 'no-store').send(Buffer.from(pdf))
                })
            )
            settingsApi.get('/public-endpoint', async () => settings.publicEndpoint())
            settingsApi.put('/public-endpoint', (request, reply) => answer(reply, () => settings.setPublicBaseUrl(body(request).url)))
            settingsApi.post('/public-endpoint/check', (_request, reply) => answer(reply, () => settings.checkPublicEndpoint()))
        },
        { prefix: '/operator/settings' }
    )

    app.register(
        async (setupApi) => {
            // Same token as the operator API: the assistant can bind Stamp to an entity.
            setupApi.addHook('onRequest', operatorAuth(options.operatorToken))
            const { setup } = options
            const mask = options.redact ?? ((text: string) => text)
            /** Answers the status, or why the operation could not be done, never a stack. */
            const answer = async (request: FastifyRequest, reply: FastifyReply, operation: () => Promise<unknown>) => {
                try {
                    return await operation()
                } catch (error) {
                    const message = mask(error instanceof Error ? error.message : String(error))
                    if (error instanceof Error && error.name === 'SetupInputError') return reply.code(400).send({ error: ERROR_CODE.SETUP_INVALID, message })
                    request.log.warn({ message }, 'Setup operation failed')
                    return reply.code(502).send({ error: ERROR_CODE.SETUP_FAILED, message })
                }
            }
            const body = (request: FastifyRequest): Record<string, unknown> =>
                typeof request.body === 'object' && request.body !== null ? (request.body as Record<string, unknown>) : {}

            setupApi.get('/status', (request, reply) => answer(request, reply, () => setup.status()))
            setupApi.put('/access', (request, reply) => answer(request, reply, () => setup.saveAccess(body(request))))
            setupApi.post('/registration', (request, reply) => answer(request, reply, () => setup.prepareRegistration(body(request))))
            setupApi.post('/registration/signed', (request, reply) => answer(request, reply, () => setup.submitRegistration(body(request).signedTransaction)))
            setupApi.delete('/registration', (request, reply) => answer(request, reply, () => setup.cancelRegistration()))
            setupApi.put('/service-did', (request, reply) => answer(request, reply, () => setup.chooseServiceDid(body(request).serviceDid)))
            setupApi.put('/mode', (request, reply) => answer(request, reply, () => setup.setRegistrationMode(body(request).mode)))
            setupApi.post('/funding', (request, reply) => answer(request, reply, () => setup.prepareFunding(body(request))))
            setupApi.post('/funding/signed', (request, reply) => answer(request, reply, () => setup.submitFunding(body(request).signedTransaction)))
            setupApi.delete('/funding', (request, reply) => answer(request, reply, () => setup.cancelFunding()))
            setupApi.get('/service-document', (request, reply) => answer(request, reply, () => setup.serviceIdentity()))
            setupApi.post('/service-document', (request, reply) => answer(request, reply, () => setup.prepareServiceDocument(body(request))))
            setupApi.post('/service-document/signed', (request, reply) => answer(request, reply, () => setup.submitServiceDocument(body(request).signedTransaction)))
            setupApi.delete('/service-document', (request, reply) => answer(request, reply, () => setup.cancelServiceDocument()))
        },
        { prefix: '/setup/api' }
    )

    return app
}

function createApp(logging: ServerLogging, bodyLimit: number): FastifyInstance {
    const redact = logging.redact
    const app = Fastify({
        logger: {
            level: logging.logLevel,
            ...(logging.logDestination === undefined ? {} : { stream: logging.logDestination }),
            ...(redact === undefined ? {} : { hooks: { streamWrite: redact } }),
        },
        bodyLimit,
    })
    app.setErrorHandler(errorHandler)
    app.get(
        '/health',
        // Polled by the Docker HEALTHCHECK: keep it out of the logs.
        { logLevel: LOG_LEVEL.SILENT },
        async (): Promise<HealthResponse> => ({ status: HEALTH_STATUS.OK })
    )
    return app
}

function parseHash(value: string): Sha256Hex {
    const normalized = value.toLowerCase()
    if (!isSha256Hex(normalized)) throw new InvalidHashError(value)
    return normalized
}

function hasPdfHeader(body: Buffer): boolean {
    return body.subarray(0, PDF_HEADER_WINDOW).includes(PDF_MAGIC)
}

/** Compares digests so the check takes the same time whatever the token length. */
function operatorAuth(expectedToken: string) {
    const expected = createHash('sha256').update(expectedToken).digest()
    return async (request: FastifyRequest, reply: FastifyReply) => {
        const header = request.headers.authorization ?? ''
        const provided = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
        const digest = createHash('sha256').update(provided).digest()
        if (provided === '' || !timingSafeEqual(digest, expected)) {
            return reply.code(401).send({ error: ERROR_CODE.UNAUTHORIZED })
        }
    }
}

function errorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply) {
    if (error instanceof InvalidHashError) {
        return reply.code(400).send({ error: ERROR_CODE.INVALID_HASH })
    }
    if (error instanceof UnsupportedDocumentError) {
        return reply.code(422).send({ error: ERROR_CODE.UNSUPPORTED_DOCUMENT, reason: error.reason })
    }
    // Fastify's own client errors (413 too large, 415 media type, 400 bad body).
    if (error.statusCode !== undefined && error.statusCode < 500) {
        return reply.code(error.statusCode).send({ error: error.code ?? error.message })
    }
    request.log.error(error)
    // Never leak internals to the caller.
    return reply.code(500).send({ error: ERROR_CODE.INTERNAL })
}
