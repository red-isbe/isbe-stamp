import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { InspectDocument } from './application/inspect-document.js'
import { RegisterEvidence } from './application/register-evidence.js'
import { VerifyEvidence } from './application/verify-evidence.js'
import { RetryFailedRegistration } from './application/retry-failed-registration.js'
import { RetryPendingRegistrations } from './application/retry-pending-registrations.js'
import { SetPublication } from './application/set-publication.js'
import { REGISTRATION_STATUS } from './domain/evidence.js'
import { SerialQueue } from './infrastructure/concurrency/serial-queue.js'
import { z } from 'zod'
import { verificationBaseUrl } from './infrastructure/config/isbe-networks.js'
import { chainOverrides, fixedRegistrationMode, loadConfig, settingsOverrides } from './infrastructure/config/env.js'
import { NodeSha256Hasher } from './infrastructure/crypto/node-sha256-hasher.js'
import { GatedLedger } from './infrastructure/ledger/gated-ledger.js'
import { IncrementalPdfStamper } from './infrastructure/pdf/incremental-pdf-stamper.js'
import { STAMP_POSITION } from './infrastructure/pdf/stamp-placement.js'
import { STAMP_CERTIFYING_TEXT } from './infrastructure/pdf/stamp-appearance.js'
import { stampPreviewPdf } from './infrastructure/pdf/stamp-preview.js'
import { PdfSignatureInspector } from './infrastructure/pdf/pdf-signature-inspector.js'
import { RegistryIssuerLookup } from './infrastructure/ledger/registry-issuer-lookup.js'
import { PdfStampMarkerReader } from './infrastructure/pdf/stamp-marker-reader.js'
import { FileDocumentStore } from './infrastructure/persistence/file-document-store.js'
import { SqliteEvidenceRepository } from './infrastructure/persistence/sqlite-evidence-repository.js'
import { ensureOperatorToken, SECRET_ORIGIN } from './infrastructure/setup/stamp-secrets.js'
import { CHECK_STATE, SetupWizard } from './infrastructure/setup/setup-wizard.js'
import { InstanceSettings, SettingsInputError } from './infrastructure/settings/instance-settings.js'
import { checkPublicEndpoint } from './infrastructure/settings/public-endpoint-check.js'
import { PublicationReach } from './infrastructure/settings/publication-reach.js'
import { SystemClock, UuidGenerator } from './infrastructure/system.js'
import { buildOperatorServer, buildPublicServer } from './interfaces/http/server.js'

const SHUTDOWN_SIGNALS = ['SIGINT', 'SIGTERM'] as const
// <root>/public both from src/main.ts (development) and dist/main.js (image).
const UI_DIRECTORY = fileURLToPath(new URL('../public', import.meta.url))

/** Values masked in every log line; an RPC URL may carry an access key. */
const secrets = new Set<string>()

function addSecret(secret: string | undefined): void {
    if (secret !== undefined && secret !== '') secrets.add(secret)
}

/** Replaces every occurrence of the secrets, including those the setup adds later. */
function redact(text: string): string {
    let masked = text
    for (const secret of secrets) masked = masked.replaceAll(secret, '[redacted]')
    return masked
}

/** Composition root: the only place that knows every concrete adapter. */
async function main(): Promise<void> {
    // Everything Stamp writes (record, documents, key) is readable by its own user only.
    process.umask(0o077)
    // First start: the access token is created where the operator can read it, never logged.
    const tokenFile = process.env.OPERATOR_TOKEN_FILE
    const tokenOrigin = tokenFile === undefined || tokenFile === '' ? null : ensureOperatorToken(tokenFile)
    const config = loadConfig()
    addSecret(config.RPC_URL)

    const repository = new SqliteEvidenceRepository(join(config.DATA_DIR, 'evidence.db'))
    const documents = new FileDocumentStore(join(config.DATA_DIR, 'documents'))
    const ledger = new GatedLedger()
    // Decoded now: a wrong logo stops Stamp at startup, not on the first stamp.
    const instanceSettings = await InstanceSettings.open(config.DATA_DIR, settingsOverrides(config))
    // Read-only: built from the saved ISBE access, so both work before the setup is complete.
    const registryReader = () => wizard.registryReader()
    const registrarDeps = {
        ledger,
        // Confirms a registration sent before a change of mode or key under the identity it was sent as.
        issuerRecords: new RegistryIssuerLookup(registryReader),
        repository,
        documents,
        // Read on every stamp: a change in the settings page applies to the next document.
        stamper: new IncrementalPdfStamper(() => instanceSettings.stampTemplate()),
        hasher: new NodeSha256Hasher(),
        clock: new SystemClock(),
    }
    // VERIFICATION_BASE_URL, or the portal of the ISBE network the setup connected to.
    const verifierUrl = () => verificationBaseUrl(config.VERIFICATION_BASE_URL, wizard.chainId())
    const settings = {
        verificationBaseUrl: verifierUrl,
        inclusionTimeoutMs: config.INCLUSION_TIMEOUT_MS,
        maxAttempts: config.MAX_SUBMISSION_ATTEMPTS,
        retryBaseDelayMs: config.RETRY_INTERVAL_MS,
        retryMaxDelayMs: config.RETRY_BACKOFF_MAX_MS,
    }
    const inspector = new PdfSignatureInspector()
    const markers = new PdfStampMarkerReader()
    const register = new RegisterEvidence(
        {
            ...registrarDeps,
            inspector,
            markers,
            ids: new UuidGenerator(),
        },
        settings
    )
    const inspectDocument = new InspectDocument({ hasher: registrarDeps.hasher, inspector, markers, repository, ledger, reader: registryReader })
    const verifyEvidence = new VerifyEvidence({ reader: registryReader, repository, documents, issuerDid: () => ledger.issuerDid, issuerAccount: () => ledger.issuerAccount })
    const retry = new RetryPendingRegistrations(registrarDeps, settings)
    const retryFailed = new RetryFailedRegistration(registrarDeps, settings)
    const publication = new SetPublication(registrarDeps)
    const signingQueue = new SerialQueue()
    const publicationReach = new PublicationReach({
        mode: () => wizard.registrationMode(),
        publicUrl: () => instanceSettings.publicBaseUrl(),
        identity: () => wizard.serviceIdentity(),
        now: () => Date.now(),
        onUnknown: (reason) => log.warn({ reason: redact(reason) }, 'Could not check whether published files are reachable'),
    })
    /** Runs a change that may alter what verifiers can reach, then forgets the cached answer. */
    const reachChange = async <T>(change: Promise<T>): Promise<T> => {
        try {
            return await change
        } finally {
            publicationReach.invalidate()
        }
    }
    /** A confirmed evidence of this instance, to check that the public address serves it. */
    const sampleEvidence = async () => {
        const { items } = await repository.list({ limit: 20, offset: 0 })
        const registered = items.map((document) => document.original).find((original) => original.status === REGISTRATION_STATUS.REGISTERED && original.inclusion !== null)
        return registered === undefined ? null : { hash: registered.hash, transactionHash: registered.inclusion?.transactionHash ?? '' }
    }

    const operator = buildOperatorServer({
        logLevel: config.LOG_LEVEL,
        redact,
        operatorToken: config.OPERATOR_TOKEN,
        maxUploadBytes: config.MAX_UPLOAD_BYTES,
        uiDirectory: UI_DIRECTORY,
        ui: {
            verificationBaseUrl: verifierUrl,
            explorerTxUrl: config.EXPLORER_TX_URL ?? null,
        },
        services: {
            registerEvidence: (input) => signingQueue.run(() => register.execute(input)),
            retryFailed: (hash) => signingQueue.run(() => retryFailed.execute(hash)),
            findEvidence: (hash) => repository.findByHash(hash),
            listEvidence: (page) => repository.list(page),
            loadDocument: (hash) => documents.load(hash),
            // In the signing queue: never interleaved with a registration saving the same document.
            setPublication: (hash, published) => signingQueue.run(() => publication.execute(hash, published)),
            listPublished: () => repository.findPublished(),
            isReady: () => ledger.isOpen,
            hash: (pdf) => registrarDeps.hasher.sha256(pdf),
            inspectDocument: (pdf) => inspectDocument.execute(pdf),
            verify: (hash, pageIndex, pageLength) => verifyEvidence.execute(hash, pageIndex, pageLength),
            publicationReach: () => publicationReach.view(),
            connection: () => {
                const last = wizard.lastStatus()
                if (last === null) return null
                const { status } = last
                return {
                    ready: status.ready,
                    completedAt: status.completedAt,
                    checkedAt: last.checkedAt,
                    checks: status.checks,
                    mode: status.mode,
                    entityDid: status.serviceDid?.entityDid ?? null,
                    account: status.mode === 'role' ? status.key.address : null,
                    serviceDid: status.serviceDid === null ? null : (status.serviceDid.text ?? status.serviceDid.bytes32),
                    chainId: status.access.chainId,
                    balance: status.key.balance,
                    costPerDocument: status.costPerDocument,
                }
            },
        },
        settings: {
            stamp: () => ({
                ...instanceSettings.stampView(),
                // Shown, never editable: what every stamp certifies, and where its QR leads.
                certifyingText: STAMP_CERTIFYING_TEXT,
                verificationBaseUrl: verifierUrl(),
            }),
            setStampPosition: (position) => instanceSettings.setStampPosition(position),
            setStampLogo: (image) => instanceSettings.setStampLogo(image),
            removeStampLogo: () => instanceSettings.removeStampLogo(),
            stampLogo: () => instanceSettings.stampLogo(),
            stampPreview: async (position) => {
                const proposed = position === undefined || position === '' ? undefined : z.enum(STAMP_POSITION).safeParse(position)
                if (proposed !== undefined && !proposed.success) throw new SettingsInputError('Posición del sello desconocida')
                const template = instanceSettings.stampTemplate()
                const stamper = new IncrementalPdfStamper({ ...template, ...(proposed === undefined ? {} : { position: proposed.data }) })
                return stampPreviewPdf(stamper, verifierUrl())
            },
            publicEndpoint: () => instanceSettings.publicEndpointView(),
            setPublicBaseUrl: (url) => reachChange(instanceSettings.setPublicBaseUrl(url)),
            checkPublicEndpoint: async () => {
                const url = instanceSettings.publicBaseUrl()
                if (url === null) throw new SettingsInputError('Indica primero la URL pública de Stamp')
                return checkPublicEndpoint(url, await sampleEvidence())
            },
        },
        setup: {
            status: () => wizard.status(),
            saveAccess: (input) => wizard.saveAccess(input),
            prepareRegistration: (input) => wizard.prepareRegistration(input),
            submitRegistration: (signed) => wizard.submitRegistration(signed),
            cancelRegistration: () => wizard.cancelRegistration(),
            chooseServiceDid: (serviceDid) => wizard.chooseServiceDid(serviceDid),
            setRegistrationMode: (mode) => reachChange(wizard.setRegistrationMode(mode)),
            prepareFunding: (input) => wizard.prepareFunding(input),
            submitFunding: (signed) => wizard.submitFunding(signed),
            cancelFunding: () => wizard.cancelFunding(),
            serviceIdentity: () => wizard.serviceIdentity(),
            prepareServiceDocument: (input) => wizard.prepareServiceDocument(input),
            submitServiceDocument: (signed) => reachChange(wizard.submitServiceDocument(signed)),
            cancelServiceDocument: () => wizard.cancelServiceDocument(),
        },
    })
    const publicServer = buildPublicServer({
        logLevel: config.LOG_LEVEL,
        redact,
        findEvidence: (hash) => repository.findByHash(hash),
        loadDocument: (hash) => documents.load(hash),
        publicBaseUrl: () => instanceSettings.publicBaseUrl(),
    })
    const log = operator.log
    const wizard = new SetupWizard({
        dataDir: config.DATA_DIR,
        keyFiles: { keystorePath: config.KEYSTORE_PATH, passwordPath: config.KEYSTORE_PASSWORD_FILE },
        overrides: chainOverrides(config),
        fixedRegistrationMode: fixedRegistrationMode(config),
        // Swapped in the signing queue: never under an upload or a retry in progress.
        onReady: ({ ledger: connected, description }) => {
            void signingQueue.run(async () => ledger.open(connected))
            log.info({ ledger: description }, 'Evidence ledger ready')
        },
        onBlocked: () => {
            void signingQueue.run(async () => ledger.close())
            log.warn({}, 'Evidence registration stopped until the setup is complete (/setup)')
        },
        addSecret,
        publicBaseUrl: () => instanceSettings.publicBaseUrl(),
        log,
    })

    const retryTimer = setInterval(() => {
        // Not ready yet: check again, so Stamp turns itself on once the role is granted,
        // the balance arrives or the node is back, without anyone opening /setup.
        if (!ledger.isOpen) {
            wizard.status().catch((error: unknown) => log.warn({ reason: redact(error instanceof Error ? error.message : String(error)) }, 'Setup checks failed'))
            return
        }
        signingQueue
            .run(() => retry.execute())
            .then(
                (summary) => {
                    if (summary.checked > 0) log.info({ summary }, 'Pending registrations retried')
                },
                (error: unknown) => log.error(error, 'Pending retry failed')
            )
    }, config.RETRY_INTERVAL_MS)

    // docker stop sends SIGTERM: close cleanly so in-flight requests finish.
    for (const signal of SHUTDOWN_SIGNALS) {
        process.once(signal, () => {
            log.info({ signal }, 'Shutting down')
            clearInterval(retryTimer)
            Promise.all([operator.close(), publicServer.close()]).then(
                () => {
                    repository.close()
                    process.exit(0)
                },
                (error: unknown) => {
                    log.error(error, 'Error during shutdown')
                    process.exit(1)
                }
            )
        })
    }

    await operator.listen({ host: config.HOST, port: config.OPERATOR_PORT })
    await publicServer.listen({ host: config.HOST, port: config.PUBLIC_PORT })
    if (tokenOrigin === SECRET_ORIGIN.CREATED) log.info({ file: 'local-secrets/operator.token' }, 'Operator access token created')
    await wizard.start()
    // Resumes where the setup was left; a network that is down only delays it.
    try {
        const status = await wizard.status()
        if (!status.ready) {
            const pending = status.checks.filter((check) => check.state !== CHECK_STATE.OK && check.state !== CHECK_STATE.BLOCKED).map((check) => `${check.id}: ${check.detail}`)
            log.warn({ pending }, `Setup not complete: open http://localhost:${config.OPERATOR_PORT}/setup`)
        }
    } catch (error) {
        log.warn({ reason: redact(error instanceof Error ? error.message : String(error)) }, 'Setup checks failed: open /setup to retry')
    }
}

main().catch((error: unknown) => {
    console.error(redact(error instanceof Error ? (error.stack ?? error.message) : String(error)))
    process.exit(1)
})
