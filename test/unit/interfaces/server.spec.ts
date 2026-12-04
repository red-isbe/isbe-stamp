import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { INCLUSION_OUTCOME } from '../../../src/application/ports/evidence-ledger.js'
import {
    REGISTER_EVIDENCE_WARNING,
    RegisterEvidence,
} from '../../../src/application/register-evidence.js'
import { UNSUPPORTED_DOCUMENT_REASON, UnsupportedDocumentError } from '../../../src/domain/errors.js'
import { RetryFailedRegistration } from '../../../src/application/retry-failed-registration.js'
import { SetPublication } from '../../../src/application/set-publication.js'
import { PDF_SIGNATURE_STATE } from '../../../src/domain/stamp-policy.js'
import { LOG_LEVEL } from '../../../src/infrastructure/config/env.js'
import { NodeSha256Hasher } from '../../../src/infrastructure/crypto/node-sha256-hasher.js'
import {
    ERROR_CODE,
    HEALTH_STATUS,
    buildOperatorServer,
    buildPublicServer,
} from '../../../src/interfaces/http/server.js'
import {
    FAKE_ISSUER_DID,
    FAKE_SIGNER,
    FakeLedger,
    FakePdfInspector,
    FakePdfStamper,
    FakeRegistryReader,
    FakeStampMarkerReader,
    FixedClock,
    InMemoryDocumentStore,
    InMemoryEvidenceRepository,
    SequentialIds,
} from '../../support/fakes.js'
import { InspectDocument } from '../../../src/application/inspect-document.js'
import { VerifyEvidence } from '../../../src/application/verify-evidence.js'

const TOKEN = 'operator-token-with-at-least-32-chars'
const AUTH = { authorization: `Bearer ${TOKEN}` }
const PDF = Buffer.from('%PDF-1.7\n...original content...\n%%EOF\n')
const hasher = new NodeSha256Hasher()
const ORIGINAL_HASH = hasher.sha256(PDF)

const UI_DIRECTORY = fileURLToPath(new URL('../../../public', import.meta.url))

describe('HTTP servers', () => {
    let app: FastifyInstance
    let publicApp: FastifyInstance
    let ledger: FakeLedger
    let inspector: FakePdfInspector
    let lines: string[]
    let ready: boolean
    let setupCalls: string[]
    let setupFailure: Error | null
    let publicBaseUrl: string | null
    let settingsCalls: string[]
    let documents: InMemoryDocumentStore
    let markers: FakeStampMarkerReader
    let registry: FakeRegistryReader

    beforeEach(() => {
        const clock = new FixedClock(new Date('2026-10-05T10:00:00Z'))
        ledger = new FakeLedger(clock)
        inspector = new FakePdfInspector(PDF_SIGNATURE_STATE.UNSIGNED)
        const repository = new InMemoryEvidenceRepository()
        documents = new InMemoryDocumentStore()
        const deps = {
            ledger,
            repository,
            documents,
            stamper: new FakePdfStamper(),
            hasher,
            clock,
        }
        const settings = { verificationBaseUrl: () => 'https://verificacion.redisbe.com', inclusionTimeoutMs: 1_000, maxAttempts: 3, retryBaseDelayMs: 60_000, retryMaxDelayMs: 600_000 }
        markers = new FakeStampMarkerReader()
        registry = new FakeRegistryReader()
        const reader = async () => registry
        const inspect = new InspectDocument({ hasher, inspector, markers, repository, ledger, reader })
        const verify = new VerifyEvidence({ reader, repository, documents, issuerDid: () => ledger.issuerDid })
        const retryFailed = new RetryFailedRegistration(deps, settings)
        const register = new RegisterEvidence(
            {
                ledger,
                repository,
                documents,
                inspector,
                markers,
                stamper: new FakePdfStamper(),
                hasher,
                clock,
                ids: new SequentialIds(),
            },
            { verificationBaseUrl: () => 'https://verificacion.redisbe.com', inclusionTimeoutMs: 1_000, maxAttempts: 3, retryBaseDelayMs: 60_000, retryMaxDelayMs: 600_000 }
        )
        const publication = new SetPublication({ repository, documents, clock })
        publicBaseUrl = null
        settingsCalls = []
        lines = []
        ready = true
        setupCalls = []
        setupFailure = null
        const setupOperation = (name: string) => async (...args: unknown[]) => {
            setupCalls.push(`${name}${args.length === 0 ? '' : ` ${JSON.stringify(args[0])}`}`)
            if (setupFailure !== null) throw setupFailure
            return { ready }
        }
        app = buildOperatorServer({
            logLevel: LOG_LEVEL.INFO,
            logDestination: { write: (chunk) => lines.push(chunk) },
            operatorToken: TOKEN,
            maxUploadBytes: 1024,
            uiDirectory: UI_DIRECTORY,
            ui: { verificationBaseUrl: () => 'https://verificacion.redisbe.com', explorerTxUrl: null },
            services: {
                registerEvidence: (input) => register.execute(input),
                retryFailed: (hash) => retryFailed.execute(hash),
                findEvidence: (hash) => repository.findByHash(hash),
                listEvidence: (page) => repository.list(page),
                loadDocument: (hash) => documents.load(hash),
                setPublication: (hash, published) => publication.execute(hash, published),
                listPublished: () => repository.findPublished(),
                isReady: () => ready,
                hash: (pdf) => hasher.sha256(pdf),
                inspectDocument: (pdf) => inspect.execute(pdf),
                verify: (hash, pageIndex, pageLength) => verify.execute(hash, pageIndex, pageLength),
                connection: () => null,
                publicationReach: async () => ({ state: 'no-service-did' }),
            },
            settings: {
                stamp: () => ({ position: 'bottom-left' }),
                setStampPosition: async (position) => {
                    settingsCalls.push(`position ${String(position)}`)
                    if (position === 'middle') throw Object.assign(new Error('La posición debe ser una de: …'), { name: 'SettingsInputError' })
                    return { position }
                },
                setStampLogo: async (image) => {
                    settingsCalls.push(`logo ${image.length}`)
                    return { logo: { format: 'png' } }
                },
                removeStampLogo: async () => ({ logo: null }),
                stampLogo: () => null,
                stampPreview: async (position) => {
                    settingsCalls.push(`preview ${position ?? 'current'}`)
                    return new TextEncoder().encode('%PDF-1.7 preview')
                },
                publicEndpoint: () => ({ url: publicBaseUrl }),
                setPublicBaseUrl: async (url) => {
                    publicBaseUrl = String(url)
                    return { url }
                },
                checkPublicEndpoint: async () => ({ state: 'ok' }),
            },
            setup: {
                status: setupOperation('status'),
                saveAccess: setupOperation('saveAccess'),
                prepareRegistration: setupOperation('prepareRegistration'),
                submitRegistration: setupOperation('submitRegistration'),
                cancelRegistration: setupOperation('cancelRegistration'),
                chooseServiceDid: setupOperation('chooseServiceDid'),
                setRegistrationMode: setupOperation('setRegistrationMode'),
                prepareFunding: setupOperation('prepareFunding'),
                submitFunding: setupOperation('submitFunding'),
                cancelFunding: setupOperation('cancelFunding'),
                serviceIdentity: setupOperation('serviceIdentity'),
                prepareServiceDocument: setupOperation('prepareServiceDocument'),
                submitServiceDocument: setupOperation('submitServiceDocument'),
                cancelServiceDocument: setupOperation('cancelServiceDocument'),
            },
            redact: (line) => line.replaceAll('secret-rpc-key', '[redacted]'),
        })
        publicApp = buildPublicServer({
            logLevel: LOG_LEVEL.SILENT,
            findEvidence: (hash) => repository.findByHash(hash),
            loadDocument: (hash) => documents.load(hash),
            publicBaseUrl: () => publicBaseUrl,
        })
    })

    afterEach(async () => {
        await Promise.all([app.close(), publicApp.close()])
    })

    const upload = (body: Buffer = PDF, query = '?fileName=contrato.pdf') =>
        app.inject({
            method: 'POST',
            url: `/operator/evidence${query}`,
            headers: { ...AUTH, 'content-type': 'application/pdf' },
            payload: body,
        })

    describe('health', () => {
        it('GIVEN a running instance WHEN calling /health THEN responds ok and is not logged', async () => {
            const response = await app.inject({ method: 'GET', url: '/health' })

            expect(response.statusCode).toBe(200)
            expect(response.json()).toEqual({ status: HEALTH_STATUS.OK })
            expect(lines.some((line) => line.includes('/health'))).toBe(false)
        })
    })

    describe('log redaction', () => {
        it('GIVEN a redaction function WHEN a log line contains the secret THEN it is masked before writing', async () => {
            const secret = 'https://rpc.example/access-key-0123456789'
            const written: string[] = []
            const redacting = buildPublicServer({
                logLevel: LOG_LEVEL.INFO,
                logDestination: { write: (chunk) => written.push(chunk) },
                redact: (line) => line.replaceAll(secret, '[redacted]'),
                findEvidence: async () => null,
                loadDocument: async () => null,
                publicBaseUrl: () => null,
            })

            redacting.log.error({ info: { requestUrl: secret } }, `request to ${secret} failed`)
            await redacting.close()

            expect(written.join('')).toContain('[redacted]')
            expect(written.join('')).not.toContain('access-key-0123456789')
        })
    })

    describe('operator authentication', () => {
        it.each([
            ['no header', {}],
            ['wrong token', { authorization: 'Bearer wrong-token-wrong-token-wrong-token' }],
            ['wrong scheme', { authorization: `Basic ${TOKEN}` }],
        ])('GIVEN %s WHEN calling the operator API THEN responds 401', async (_, headers) => {
            const response = await app.inject({
                method: 'GET',
                url: `/operator/evidence/${ORIGINAL_HASH}`,
                headers,
            })

            expect(response.statusCode).toBe(401)
            expect(response.json()).toEqual({ error: ERROR_CODE.UNAUTHORIZED })
        })
    })

    describe('upload', () => {
        it('GIVEN a PDF WHEN uploading THEN registers it and links the stamped PDF', async () => {
            const response = await upload()

            expect(response.statusCode).toBe(201)
            const body = response.json()
            expect(body.evidence.fileName).toBe('contrato.pdf')
            expect(body.evidence.original).toMatchObject({ hash: ORIGINAL_HASH, status: 'registered' })
            expect(body.evidence.original.blockNumber).toMatch(/^\d+$/)
            expect(body.warnings).toEqual([])
            expect(body.stampedPdfPath).toBe(`/operator/evidence/${body.evidence.stamped.hash}/pdf`)
        })

        it('GIVEN the same PDF uploaded twice WHEN uploading again THEN responds 200 with the stored record', async () => {
            await upload()

            const response = await upload()

            expect(response.statusCode).toBe(200)
            expect(response.json().warnings).toEqual([REGISTER_EVIDENCE_WARNING.ALREADY_PROCESSED])
        })

        it('GIVEN a body that is not a PDF WHEN uploading THEN responds 415', async () => {
            const response = await upload(Buffer.from('hello'))

            expect(response.statusCode).toBe(415)
            expect(response.json()).toEqual({ error: ERROR_CODE.NOT_A_PDF })
        })

        it('GIVEN another content type WHEN uploading THEN responds 415', async () => {
            const response = await app.inject({
                method: 'POST',
                url: '/operator/evidence',
                headers: { ...AUTH, 'content-type': 'text/plain' },
                payload: 'x',
            })

            expect(response.statusCode).toBe(415)
        })

        it('GIVEN a body over the upload limit WHEN uploading THEN responds 413', async () => {
            const response = await upload(Buffer.concat([PDF, Buffer.alloc(2048)]))

            expect(response.statusCode).toBe(413)
        })

        it('GIVEN a file name with control characters WHEN uploading THEN responds 400', async () => {
            const response = await upload(PDF, `?fileName=${encodeURIComponent('bad\nname.pdf')}`)

            expect(response.statusCode).toBe(400)
            expect(response.json()).toEqual({ error: ERROR_CODE.INVALID_FILE_NAME })
        })

        it('GIVEN an encrypted PDF WHEN uploading THEN responds 422 with the reason', async () => {
            inspector.inspect = async () => {
                throw new UnsupportedDocumentError(UNSUPPORTED_DOCUMENT_REASON.ENCRYPTED)
            }

            const response = await upload()

            expect(response.statusCode).toBe(422)
            expect(response.json()).toEqual({ error: ERROR_CODE.UNSUPPORTED_DOCUMENT, reason: 'encrypted' })
        })

        it('GIVEN the node is lost after sending WHEN uploading THEN responds 201 with the registration pending, not 500', async () => {
            ledger.awaitError = new Error('socket hang up')

            const response = await upload()

            expect(response.statusCode).toBe(201)
            expect(response.json().evidence.original.status).toBe('pending')
        })

        it('GIVEN an unexpected failure WHEN uploading THEN responds 500 without leaking details', async () => {
            inspector.inspect = async () => {
                throw new Error('secret internal detail')
            }

            const response = await upload()

            expect(response.statusCode).toBe(500)
            expect(response.body).not.toContain('secret internal detail')
        })
    })

    describe('operator record and documents', () => {
        it('GIVEN an uploaded PDF WHEN downloading the original and the stamped PDF THEN returns the stored bytes', async () => {
            const stampedHash = (await upload()).json().evidence.stamped.hash

            const original = await app.inject({ method: 'GET', url: `/operator/evidence/${ORIGINAL_HASH}/pdf`, headers: AUTH })
            const stamped = await app.inject({ method: 'GET', url: `/operator/evidence/${stampedHash}/pdf`, headers: AUTH })

            expect(original.statusCode).toBe(200)
            expect(original.headers['content-type']).toBe('application/pdf')
            expect(original.rawPayload.equals(PDF)).toBe(true)
            expect(hasher.sha256(stamped.rawPayload)).toBe(stampedHash)
        })

        it('GIVEN a stamped PDF whose registration is not confirmed WHEN uploading and downloading THEN it is not delivered', async () => {
            ledger.outcomes.push(INCLUSION_OUTCOME.INCLUDED, INCLUSION_OUTCOME.TIMED_OUT)

            const body = (await upload()).json()
            const stamped = await app.inject({ method: 'GET', url: `/operator/evidence/${body.evidence.stamped.hash}/pdf`, headers: AUTH })
            const original = await app.inject({ method: 'GET', url: `/operator/evidence/${ORIGINAL_HASH}/pdf`, headers: AUTH })

            expect(body.evidence.stamped.status).toBe('pending')
            expect(body.stampedPdfPath).toBeNull()
            expect(body.warnings).toEqual([REGISTER_EVIDENCE_WARNING.STAMPED_NOT_REGISTERED])
            expect(stamped.statusCode).toBe(409)
            expect(stamped.json()).toEqual({ error: ERROR_CODE.STAMPED_NOT_REGISTERED })
            expect(original.statusCode).toBe(200)
        })

        it('GIVEN an uploaded PDF WHEN reading the operator record THEN includes the issuer DID and the signing key', async () => {
            await upload()

            const body = (await app.inject({ method: 'GET', url: `/operator/evidence/${ORIGINAL_HASH}`, headers: AUTH })).json()

            expect(body.issuerDid).toBe(FAKE_ISSUER_DID)
            expect(body.original.signer).toBe(FAKE_SIGNER)
            expect(body.stamped.signer).toBe(FAKE_SIGNER)
        })

        it('GIVEN an uploaded PDF WHEN reading the operator record by stamped hash THEN returns the full record', async () => {
            const stampedHash = (await upload()).json().evidence.stamped.hash

            const response = await app.inject({ method: 'GET', url: `/operator/evidence/${stampedHash}`, headers: AUTH })

            expect(response.statusCode).toBe(200)
            expect(response.json().fileName).toBe('contrato.pdf')
        })

        it('GIVEN an invalid hash WHEN reading THEN responds 400', async () => {
            const response = await app.inject({ method: 'GET', url: '/operator/evidence/../../etc/passwd/pdf', headers: AUTH })

            expect([400, 404]).toContain(response.statusCode)
            const direct = await app.inject({ method: 'GET', url: '/operator/evidence/not-a-hash', headers: AUTH })
            expect(direct.statusCode).toBe(400)
            expect(direct.json()).toEqual({ error: ERROR_CODE.INVALID_HASH })
        })
    })

    describe('public evidence endpoint', () => {
        it('GIVEN a confirmed registration WHEN anyone asks for its hash THEN returns only on-chain facts', async () => {
            await upload()

            const response = await publicApp.inject({ method: 'GET', url: `/evidence/${ORIGINAL_HASH.toUpperCase().replace('0X', '0x')}` })

            expect(response.statusCode).toBe(200)
            const body = response.json()
            expect(Object.keys(body).sort()).toEqual(
                ['blockNumber', 'documentUrl', 'hash', 'issuerAccount', 'issuerDid', 'kind', 'parentHash', 'registeredAt', 'signer', 'transactionHash'].sort()
            )
            expect(body).toMatchObject({
                hash: ORIGINAL_HASH,
                kind: 'original',
                issuerDid: FAKE_ISSUER_DID,
                signer: FAKE_SIGNER,
                documentUrl: null,
            })
            expect(response.body).not.toContain('contrato.pdf')
        })

        it('GIVEN a pending registration WHEN anyone asks for its hash THEN responds 404 (not confirmed on-chain)', async () => {
            ledger.outcomes.push(INCLUSION_OUTCOME.TIMED_OUT)
            await upload()

            const response = await publicApp.inject({ method: 'GET', url: `/evidence/${ORIGINAL_HASH}` })

            expect(response.statusCode).toBe(404)
        })

        it('GIVEN no operator token WHEN asking the public endpoint for documents THEN there is no route to them', async () => {
            await upload()

            const response = await publicApp.inject({ method: 'GET', url: `/evidence/${ORIGINAL_HASH}/pdf` })

            expect(response.statusCode).toBe(404)
        })
    })

    describe('publication of documents', () => {
        const publish = (hash: string, published: unknown, headers: Record<string, string> = AUTH) =>
            app.inject({ method: 'PUT', url: `/operator/evidence/${hash}/publication`, headers, payload: { published } })
        const uploaded = async () => (await upload()).json().evidence as { original: { hash: string }; stamped: { hash: string } }

        it('GIVEN a new registration WHEN anyone asks the public endpoint THEN it is private: no link and no download', async () => {
            const { original, stamped } = await uploaded()

            for (const hash of [original.hash, stamped.hash]) {
                expect((await publicApp.inject({ method: 'GET', url: `/evidence/${hash}` })).json().documentUrl).toBeNull()
                expect((await publicApp.inject({ method: 'GET', url: `/evidence/${hash}/pdf` })).statusCode).toBe(404)
            }
        })

        it('GIVEN the operator publishes the original only WHEN anyone asks THEN the original downloads and the stamped copy stays private', async () => {
            const { original, stamped } = await uploaded()

            const response = await publish(original.hash, true)

            expect(response.statusCode).toBe(200)
            expect(response.json().original.publishedAt).toBe('2026-10-05T10:00:00.000Z')
            expect(response.json().stamped.publishedAt).toBeNull()
            const metadata = await publicApp.inject({ method: 'GET', url: `/evidence/${original.hash}` })
            expect(metadata.json().documentUrl).toBe(`/evidence/${original.hash}/pdf`)
            const download = await publicApp.inject({ method: 'GET', url: `/evidence/${original.hash}/pdf` })
            expect(download.statusCode).toBe(200)
            expect(download.headers['content-type']).toBe('application/pdf')
            expect(download.headers['cache-control']).toBe('no-store')
            expect(download.rawPayload.equals(PDF)).toBe(true)
            expect((await publicApp.inject({ method: 'GET', url: `/evidence/${stamped.hash}` })).json().documentUrl).toBeNull()
            expect((await publicApp.inject({ method: 'GET', url: `/evidence/${stamped.hash}/pdf` })).statusCode).toBe(404)
        })

        it('GIVEN a public address in the settings WHEN a published file is linked THEN the link is absolute', async () => {
            const { stamped } = await uploaded()
            publicBaseUrl = 'https://evidence.example/isbe'

            await publish(stamped.hash, true)

            const metadata = await publicApp.inject({ method: 'GET', url: `/evidence/${stamped.hash}` })
            expect(metadata.json().documentUrl).toBe(`https://evidence.example/isbe/evidence/${stamped.hash}/pdf`)
        })

        it('GIVEN a published file WHEN the operator withdraws it THEN the link and the download disappear at once', async () => {
            const { original } = await uploaded()
            await publish(original.hash, true)

            const response = await publish(original.hash, false)

            expect(response.json().original.publishedAt).toBeNull()
            expect((await publicApp.inject({ method: 'GET', url: `/evidence/${original.hash}` })).json().documentUrl).toBeNull()
            expect((await publicApp.inject({ method: 'GET', url: `/evidence/${original.hash}/pdf` })).statusCode).toBe(404)
        })

        it('GIVEN a registration not confirmed on-chain WHEN publishing it THEN refuses with not-registered', async () => {
            ledger.outcomes.push(INCLUSION_OUTCOME.TIMED_OUT)
            const { original } = await uploaded()

            const response = await publish(original.hash, true)

            expect(response.statusCode).toBe(409)
            expect(response.json()).toEqual({ error: ERROR_CODE.NOT_REGISTERED })
            expect((await publicApp.inject({ method: 'GET', url: `/evidence/${original.hash}/pdf` })).statusCode).toBe(404)
        })

        it('GIVEN a file no longer in the store WHEN publishing it THEN refuses with document-missing', async () => {
            const { original } = await uploaded()
            ;(documents as unknown as { documents: Map<string, Uint8Array> }).documents.delete(original.hash)

            const response = await publish(original.hash, true)

            expect(response.statusCode).toBe(409)
            expect(response.json()).toEqual({ error: ERROR_CODE.DOCUMENT_MISSING })
        })

        it.each([['a string', 'yes'], ['nothing', undefined]])('GIVEN %s instead of a boolean WHEN publishing THEN responds 400', async (_, published) => {
            const { original } = await uploaded()

            expect((await publish(original.hash, published)).statusCode).toBe(400)
        })

        it('GIVEN no token WHEN publishing THEN responds 401 and nothing changes', async () => {
            const { original } = await uploaded()

            expect((await publish(original.hash, true, {})).statusCode).toBe(401)
            expect((await publicApp.inject({ method: 'GET', url: `/evidence/${original.hash}/pdf` })).statusCode).toBe(404)
        })

        it('GIVEN published and private documents WHEN the operator lists publications THEN gets only the published files and their public links', async () => {
            const { original } = await uploaded()
            publicBaseUrl = 'https://evidence.example'
            await publish(original.hash, true)

            const response = await app.inject({ method: 'GET', url: '/operator/publications', headers: AUTH })

            expect(response.json().items).toHaveLength(1)
            expect(response.json().items[0].publicLinks).toEqual([{ hash: original.hash, url: `https://evidence.example/evidence/${original.hash}/pdf` }])
        })

        it.each([
            ['the operator API', (hash: string) => `/operator/evidence/${hash}/pdf`],
            ['a path traversal', () => '/evidence/..%2f..%2foperator.token'],
            ['the documents folder', (hash: string) => `/documents/${hash}.pdf`],
            ['the publication API', (hash: string) => `/operator/evidence/${hash}/publication`],
            ['the settings API', () => '/operator/settings/stamp/logo'],
            ['the publications list', () => '/operator/publications'],
            ['the setup API', () => '/setup/api/service-document'],
        ])('GIVEN a private document WHEN the public endpoint is asked through %s THEN it never hands it out', async (_, url) => {
            const { original } = await uploaded()

            const response = await publicApp.inject({ method: 'GET', url: url(original.hash), headers: AUTH })

            expect([400, 404]).toContain(response.statusCode)
            expect(response.headers['content-type'] ?? '').not.toContain('application/pdf')
        })
    })

    describe('settings page', () => {
        it('GIVEN a valid position WHEN saving it THEN delegates to the settings', async () => {
            const response = await app.inject({ method: 'PUT', url: '/operator/settings/stamp', headers: AUTH, payload: { position: 'top-right' } })

            expect(response.statusCode).toBe(200)
            expect(settingsCalls).toEqual(['position top-right'])
        })

        it('GIVEN an input the settings refuse WHEN saving THEN responds 400 with the reason', async () => {
            const response = await app.inject({ method: 'PUT', url: '/operator/settings/stamp', headers: AUTH, payload: { position: 'middle' } })

            expect(response.statusCode).toBe(400)
            expect(response.json()).toMatchObject({ error: ERROR_CODE.SETTINGS_INVALID, message: expect.stringContaining('posición') })
        })

        it('GIVEN a PNG body WHEN uploading the logo THEN passes its bytes to the settings', async () => {
            const response = await app.inject({ method: 'PUT', url: '/operator/settings/stamp/logo', headers: { ...AUTH, 'content-type': 'image/png' }, payload: Buffer.alloc(10) })

            expect(response.statusCode).toBe(200)
            expect(settingsCalls).toEqual(['logo 10'])
        })

        it('GIVEN a proposed position WHEN asking for a preview THEN returns a PDF shown inline, never cached', async () => {
            const response = await app.inject({ method: 'GET', url: '/operator/settings/stamp/preview?position=top-left', headers: AUTH })

            expect(response.statusCode).toBe(200)
            expect(response.headers['content-type']).toBe('application/pdf')
            expect(response.headers['content-disposition']).toContain('inline')
            expect(settingsCalls).toEqual(['preview top-left'])
        })

        it('GIVEN the operator page WHEN it frames the preview THEN the CSP allows only blobs it created', async () => {
            const csp = (await app.inject({ method: 'GET', url: '/settings' })).headers['content-security-policy']

            expect(csp).toContain('frame-src blob:')
            expect(csp).toContain("frame-ancestors 'none'")
        })

        it.each([
            ['GET', '/operator/settings/stamp'],
            ['PUT', '/operator/settings/stamp'],
            ['PUT', '/operator/settings/public-endpoint'],
            ['GET', '/operator/settings/stamp/preview'],
            ['GET', '/operator/publications'],
            ['GET', '/operator/publication-reach'],
        ] as const)('GIVEN no token WHEN calling %s %s THEN responds 401', async (method, url) => {
            expect((await app.inject({ method, url })).statusCode).toBe(401)
        })

        it('GIVEN the operator token WHEN asking whether published files are reachable THEN answers what the instance knows', async () => {
            const response = await app.inject({ method: 'GET', url: '/operator/publication-reach', headers: AUTH })

            expect(response.statusCode).toBe(200)
            expect(response.json()).toEqual({ state: 'no-service-did' })
        })

        it('GIVEN the public endpoint WHEN asked for the publication reach THEN it is not there', async () => {
            expect((await publicApp.inject({ method: 'GET', url: '/operator/publication-reach' })).statusCode).toBe(404)
        })

        it('GIVEN the service document routes WHEN called THEN delegate to the setup assistant', async () => {
            for (const [method, url, payload] of [
                ['GET', '/setup/api/service-document', undefined],
                ['POST', '/setup/api/service-document', { controllerAddress: '0xabc' }],
                ['POST', '/setup/api/service-document/signed', { signedTransaction: '0x01' }],
                ['DELETE', '/setup/api/service-document', undefined],
            ] as const) {
                expect((await app.inject({ method, url, headers: AUTH, ...(payload === undefined ? {} : { payload }) })).statusCode).toBe(200)
            }

            expect(setupCalls).toEqual(['serviceIdentity', 'prepareServiceDocument {"controllerAddress":"0xabc"}', 'submitServiceDocument "0x01"', 'cancelServiceDocument'])
        })
    })

    describe('operator retry of failed registrations', () => {
        const retry = (hash: string, headers: Record<string, string> = AUTH) =>
            app.inject({ method: 'POST', url: `/operator/evidence/${hash}/retry`, headers })

        it('GIVEN a registration that failed to send WHEN the operator retries it THEN responds with the registered record', async () => {
            ledger.submitError = new Error('RPC unreachable')
            await upload()
            ledger.submitError = null

            const response = await retry(ORIGINAL_HASH)

            expect(response.statusCode).toBe(200)
            expect(response.json().original.status).toBe('registered')
            expect(response.json().stampStatus).toBe('stamped')
        })

        it('GIVEN a registration that did not fail WHEN retried THEN responds 409', async () => {
            await upload()

            const response = await retry(ORIGINAL_HASH)

            expect(response.statusCode).toBe(409)
            expect(response.json()).toEqual({ error: ERROR_CODE.NOT_FAILED })
        })

        it('GIVEN an unknown hash WHEN retried THEN responds 404', async () => {
            expect((await retry(ORIGINAL_HASH)).statusCode).toBe(404)
        })

        it('GIVEN no operator token WHEN retrying THEN responds 401', async () => {
            expect((await retry(ORIGINAL_HASH, {})).statusCode).toBe(401)
        })
    })

    describe('port separation', () => {
        it.each([
            ['GET', '/'],
            ['GET', '/ui/app.js'],
            ['GET', '/operator/config'],
            ['GET', '/operator/evidence'],
            ['POST', '/operator/evidence'],
            ['GET', `/operator/evidence/${ORIGINAL_HASH}/pdf`],
        ] as const)('GIVEN the public server WHEN calling %s %s THEN the route does not exist', async (method, url) => {
            const response = await publicApp.inject({ method, url, headers: AUTH })

            expect(response.statusCode).toBe(404)
        })

        it('GIVEN the public server WHEN calling /health THEN responds ok', async () => {
            expect((await publicApp.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200)
        })
    })

    describe('operator UI', () => {
        it.each([
            ['/', 'text/html'],
            ['/ui/app.js', 'text/javascript'],
            ['/ui/styles.css', 'text/css'],
            ['/setup', 'text/html'],
            ['/ui/setup.js', 'text/javascript'],
            ['/settings', 'text/html'],
            ['/ui/settings.js', 'text/javascript'],
            ['/ui/authorization.js', 'text/javascript'],
            ['/ui/funding.js', 'text/javascript'],
            ['/ui/brand/isbe-rgb-neg.svg', 'image/svg+xml'],
            ['/ui/brand/alastria-color.svg', 'image/svg+xml'],
            ['/ui/fonts/inter-latin.woff2', 'font/woff2'],
        ])('GIVEN the operator server WHEN loading %s THEN serves it with strict security headers', async (url, type) => {
            const response = await app.inject({ method: 'GET', url })

            expect(response.statusCode).toBe(200)
            expect(response.headers['content-type']).toContain(type)
            expect(response.headers['content-security-policy']).toContain("script-src 'self'")
            expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'")
            expect(response.headers['x-frame-options']).toBe('DENY')
            expect(response.headers['x-content-type-options']).toBe('nosniff')
        })

        it.each(['/', '/setup', '/settings'])('GIVEN the UI page %s WHEN inspecting it THEN has no inline script or style the CSP would block', async (url) => {
            const html = (await app.inject({ method: 'GET', url })).body

            expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/)
            expect(html).not.toMatch(/\sstyle=/)
            expect(html).not.toMatch(/\son[a-z]+=/)
        })

        it.each(['/ui/app.js', '/ui/setup.js', '/ui/settings.js', '/ui/authorization.js', '/ui/funding.js'])('GIVEN the UI script %s WHEN inspecting it THEN never renders API data as markup', async (url) => {
            const source = (await app.inject({ method: 'GET', url })).body
            // Only code matters: the file's own comments explain the rule.
            const script = source.replace(/^\s*\/\/.*$/gm, '')

            expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/)
        })

        it('GIVEN the UI texts WHEN inspecting them THEN use the mandatory terminology', async () => {
            const texts = ['/', '/ui/app.js', '/setup', '/ui/setup.js', '/settings', '/ui/settings.js', '/ui/authorization.js', '/ui/funding.js'].map(async (url) => (await app.inject({ method: 'GET', url })).body.toLowerCase())

            for (const text of await Promise.all(texts)) {
                expect(text).not.toContain('sello de tiempo')
            }
            expect((await app.inject({ method: 'GET', url: '/' })).body).toContain('Registro de evidencia')
        })
    })

    describe('operator listing and config', () => {
        it('GIVEN uploaded documents WHEN listing THEN returns operator records newest first with paging info', async () => {
            await upload()

            const response = await app.inject({ method: 'GET', url: '/operator/evidence?limit=10', headers: AUTH })

            expect(response.statusCode).toBe(200)
            expect(response.json()).toMatchObject({ total: 1, limit: 10, offset: 0 })
            expect(response.json().items[0].fileName).toBe('contrato.pdf')
        })

        it.each(['limit=0', 'limit=201', 'offset=-1', 'limit=abc'])(
            'GIVEN an invalid page (%s) WHEN listing THEN responds 400',
            async (query) => {
                const response = await app.inject({ method: 'GET', url: `/operator/evidence?${query}`, headers: AUTH })

                expect(response.statusCode).toBe(400)
                expect(response.json()).toEqual({ error: ERROR_CODE.INVALID_PAGE })
            }
        )

        it('GIVEN an operator WHEN reading the UI config THEN gets only non-secret settings', async () => {
            const response = await app.inject({ method: 'GET', url: '/operator/config', headers: AUTH })

            expect(response.json()).toEqual({
                verificationBaseUrl: 'https://verificacion.redisbe.com',
                explorerTxUrl: null,
                ready: true,
                publicBaseUrl: null,
            })
        })

        it('GIVEN no token WHEN reading the UI config THEN responds 401', async () => {
            expect((await app.inject({ method: 'GET', url: '/operator/config' })).statusCode).toBe(401)
        })
    })

    describe('setup', () => {
        it('GIVEN the setup is not complete WHEN uploading THEN refuses with setup-incomplete and registers nothing', async () => {
            ready = false

            const response = await upload()

            expect(response.statusCode).toBe(503)
            expect(response.json()).toEqual({ error: ERROR_CODE.SETUP_INCOMPLETE })
            expect(ledger.submissions).toHaveLength(0)
        })

        it('GIVEN the setup is not complete WHEN retrying a registration THEN refuses with setup-incomplete', async () => {
            ready = false

            const response = await app.inject({ method: 'POST', url: `/operator/evidence/${ORIGINAL_HASH}/retry`, headers: AUTH })

            expect(response.statusCode).toBe(503)
            expect(response.json()).toEqual({ error: ERROR_CODE.SETUP_INCOMPLETE })
        })

        it.each([
            ['GET', '/setup/api/status'],
            ['PUT', '/setup/api/access'],
            ['POST', '/setup/api/registration'],
            ['POST', '/setup/api/registration/signed'],
            ['DELETE', '/setup/api/registration'],
            ['PUT', '/setup/api/service-did'],
            ['PUT', '/setup/api/mode'],
            ['POST', '/setup/api/funding'],
            ['POST', '/setup/api/funding/signed'],
            ['DELETE', '/setup/api/funding'],
        ] as const)('GIVEN no token WHEN calling %s %s THEN responds 401 and does nothing', async (method, url) => {
            const response = await app.inject({ method, url, payload: {} })

            expect(response.statusCode).toBe(401)
            expect(setupCalls).toEqual([])
        })

        it('GIVEN the operator token WHEN sending a signed transaction THEN hands it to the assistant and answers its status', async () => {
            const response = await app.inject({ method: 'POST', url: '/setup/api/registration/signed', headers: AUTH, payload: { signedTransaction: '0xf86c' } })

            expect(response.statusCode).toBe(200)
            expect(response.json()).toEqual({ ready: true })
            expect(setupCalls).toEqual(['submitRegistration "0xf86c"'])
        })

        it('GIVEN the operator token WHEN choosing the registration method THEN hands it to the assistant and answers its status', async () => {
            const response = await app.inject({ method: 'PUT', url: '/setup/api/mode', headers: AUTH, payload: { mode: 'role' } })

            expect(response.statusCode).toBe(200)
            expect(response.json()).toEqual({ ready: true })
            expect(setupCalls).toEqual(['setRegistrationMode "role"'])
        })

        it('GIVEN an input the assistant refuses WHEN saving THEN responds 400 with the reason', async () => {
            setupFailure = Object.assign(new Error('The RPC URL must be a complete http(s) address'), { name: 'SetupInputError' })

            const response = await app.inject({ method: 'PUT', url: '/setup/api/access', headers: AUTH, payload: { rpcUrl: 'x' } })

            expect(response.statusCode).toBe(400)
            expect(response.json()).toEqual({ error: ERROR_CODE.SETUP_INVALID, message: 'The RPC URL must be a complete http(s) address' })
        })

        it('GIVEN the network fails WHEN checking THEN responds 502 with the reason, secrets masked', async () => {
            setupFailure = new Error('request to https://rpc.example/secret-rpc-key failed')

            const response = await app.inject({ method: 'GET', url: '/setup/api/status', headers: AUTH })

            expect(response.statusCode).toBe(502)
            expect(response.json()).toEqual({ error: ERROR_CODE.SETUP_FAILED, message: 'request to https://rpc.example/[redacted] failed' })
        })
    })

    describe('pre-check, prior stamps and verification', () => {
        const ENTITY_B = `0x00${'b2'.repeat(19)}${'0'.repeat(24)}`
        const marker = { page: 1, transactionHash: `0x${'cd'.repeat(32)}`, verificationUrl: null, referencedHash: ORIGINAL_HASH }

        it('GIVEN a PDF WHEN pre-checking it THEN answers its hash and plan without registering anything', async () => {
            const response = await app.inject({ method: 'POST', url: '/operator/evidence/inspect', headers: { ...AUTH, 'content-type': 'application/pdf' }, payload: PDF })

            expect(response.statusCode).toBe(200)
            expect(response.json()).toMatchObject({ hash: ORIGINAL_HASH, plan: 'register-and-stamp', ownChecked: true, own: null, entities: 0 })
            expect(ledger.submissions).toEqual([])
        })

        it('GIVEN the setup is incomplete WHEN pre-checking THEN still answers: it signs nothing', async () => {
            ready = false

            const response = await app.inject({ method: 'POST', url: '/operator/evidence/inspect', headers: { ...AUTH, 'content-type': 'application/pdf' }, payload: PDF })

            expect(response.statusCode).toBe(200)
        })

        it('GIVEN a PDF with an ISBE stamp WHEN uploading without stampMode THEN responds 409 and sends nothing', async () => {
            markers.found = { markers: [marker], earlierRevisions: [] }

            const response = await upload()

            expect(response.statusCode).toBe(409)
            expect(response.json()).toEqual({ error: ERROR_CODE.PRIOR_STAMP_DETECTED, markers: [marker] })
            expect(ledger.submissions).toEqual([])
        })

        it('GIVEN a PDF with an ISBE stamp WHEN the operator keeps it THEN registers the hash only', async () => {
            markers.found = { markers: [marker], earlierRevisions: [] }

            const response = await upload(PDF, '?fileName=sellado.pdf&stampMode=keep-existing')

            expect(response.statusCode).toBe(201)
            expect(response.json().warnings).toEqual([REGISTER_EVIDENCE_WARNING.PRIOR_STAMP_KEPT])
            expect(ledger.submissions).toHaveLength(1)
        })

        it('GIVEN an unknown stampMode WHEN uploading THEN responds 400', async () => {
            const response = await upload(PDF, '?fileName=a.pdf&stampMode=whatever')

            expect(response.statusCode).toBe(400)
            expect(response.json()).toEqual({ error: ERROR_CODE.INVALID_STAMP_MODE })
        })

        it('GIVEN a hash registered by two entities WHEN verifying it THEN lists both records', async () => {
            registry.add(ORIGINAL_HASH, { didBytes32: `0x00${'a1'.repeat(19)}${'0'.repeat(24)}`, did: FAKE_ISSUER_DID })
            registry.add(ORIGINAL_HASH, { didBytes32: ENTITY_B })

            const response = await app.inject({ method: 'GET', url: `/operator/verify/${ORIGINAL_HASH}`, headers: AUTH })

            expect(response.statusCode).toBe(200)
            const body = response.json()
            expect(body.total).toBe(2)
            expect(body.records.map((record: { own: boolean; blockNumber: string }) => [record.own, record.blockNumber])).toEqual([[true, '100'], [false, '101']])
        })

        it('GIVEN a file WHEN verifying it THEN hashes its exact bytes', async () => {
            const bytes = Buffer.concat([PDF, Buffer.from(' ')])

            const response = await app.inject({ method: 'POST', url: '/operator/verify', headers: { ...AUTH, 'content-type': 'application/octet-stream' }, payload: bytes })

            expect(response.statusCode).toBe(200)
            expect(response.json()).toMatchObject({ hash: hasher.sha256(bytes), total: 0 })
        })

        it('GIVEN the node cannot be reached WHEN verifying THEN responds 503 with the reason, secrets masked', async () => {
            registry.failure = new Error('request to https://rpc.example/secret-rpc-key failed')

            const response = await app.inject({ method: 'GET', url: `/operator/verify/${ORIGINAL_HASH}`, headers: AUTH })

            expect(response.statusCode).toBe(503)
            expect(response.json()).toEqual({ error: ERROR_CODE.NOT_CONNECTED, message: 'request to https://rpc.example/[redacted] failed', hash: ORIGINAL_HASH })
        })

        it('GIVEN a page length over the limit WHEN verifying THEN responds 400', async () => {
            const response = await app.inject({ method: 'GET', url: `/operator/verify/${ORIGINAL_HASH}?pageLength=500`, headers: AUTH })

            expect(response.statusCode).toBe(400)
        })

        it('GIVEN no token WHEN verifying THEN responds 401', async () => {
            const response = await app.inject({ method: 'GET', url: `/operator/verify/${ORIGINAL_HASH}` })

            expect(response.statusCode).toBe(401)
        })
    })
})
