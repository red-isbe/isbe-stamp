import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LOG_LEVEL, chainOverrides, fixedRegistrationMode, loadConfig, settingsOverrides } from '../../../src/infrastructure/config/env.js'
import { parseServiceDid } from '../../../src/infrastructure/identity/isbe-did.js'

const TOKEN = 'operator-token-with-at-least-32-chars'

describe('loadConfig', () => {
    it('GIVEN only the operator token WHEN loading THEN applies container defaults', () => {
        expect(loadConfig({ OPERATOR_TOKEN: TOKEN })).toEqual({
            HOST: '0.0.0.0',
            OPERATOR_PORT: 8080,
            PUBLIC_PORT: 8081,
            LOG_LEVEL: LOG_LEVEL.INFO,
            INCLUSION_TIMEOUT_MS: 60_000,
            DATA_DIR: '/data',
            KEYSTORE_PATH: '/secrets/stamp.keystore.json',
            KEYSTORE_PASSWORD_FILE: '/secrets/keystore.password',
            OPERATOR_TOKEN: TOKEN,
            MAX_UPLOAD_BYTES: 50 * 1024 * 1024,
            RETRY_INTERVAL_MS: 60_000,
            RETRY_BACKOFF_MAX_MS: 30 * 60_000,
            MAX_SUBMISSION_ATTEMPTS: 5,
        })
    })

    it('GIVEN no operator token or a short one WHEN loading THEN refuses to start', () => {
        expect(() => loadConfig({})).toThrow(/OPERATOR_TOKEN/)
        expect(() => loadConfig({ OPERATOR_TOKEN: 'short' })).toThrow(/OPERATOR_TOKEN: must be at least 32 characters/)
    })

    it('GIVEN invalid variables WHEN loading THEN fails listing every invalid one', () => {
        expect(() =>
            loadConfig({ OPERATOR_TOKEN: TOKEN, OPERATOR_PORT: '70000', VERIFICATION_BASE_URL: 'not-a-url' })
        ).toThrow(/OPERATOR_PORT.*VERIFICATION_BASE_URL|VERIFICATION_BASE_URL.*OPERATOR_PORT/)
    })

    it('GIVEN an unknown stamp position WHEN loading THEN refuses to start', () => {
        expect(() => loadConfig({ OPERATOR_TOKEN: TOKEN, STAMP_POSITION: 'middle' })).toThrow(/STAMP_POSITION/)
        expect(loadConfig({ OPERATOR_TOKEN: TOKEN, STAMP_POSITION: 'top-right' }).STAMP_POSITION).toBe('top-right')
    })

    it('GIVEN no REGISTRATION_MODE WHEN loading THEN the method is not fixed: the assistant chooses it (Service DID by default)', () => {
        const config = loadConfig({ OPERATOR_TOKEN: TOKEN })

        expect(config.REGISTRATION_MODE).toBeUndefined()
        expect(fixedRegistrationMode(config)).toBeUndefined()
    })

    it('GIVEN REGISTRATION_MODE or SERVICE_DID WHEN loading THEN the method is fixed for the deployment', () => {
        expect(fixedRegistrationMode(loadConfig({ OPERATOR_TOKEN: TOKEN, REGISTRATION_MODE: 'role' }))).toBe('role')
        expect(fixedRegistrationMode(loadConfig({ OPERATOR_TOKEN: TOKEN, REGISTRATION_MODE: 'service-did' }))).toBe('service-did')
        expect(fixedRegistrationMode(loadConfig({ OPERATOR_TOKEN: TOKEN, SERVICE_DID: `0x${'ab'.repeat(32)}` }))).toBe('service-did')
    })

    it('GIVEN REGISTRATION_MODE WHEN loading THEN accepts service-did and role, and refuses a Service DID in role mode', () => {
        expect(loadConfig({ OPERATOR_TOKEN: TOKEN, REGISTRATION_MODE: 'role' }).REGISTRATION_MODE).toBe('role')
        expect(() => loadConfig({ OPERATOR_TOKEN: TOKEN, REGISTRATION_MODE: 'eoa' })).toThrow(/REGISTRATION_MODE/)
        expect(() => loadConfig({ OPERATOR_TOKEN: TOKEN, REGISTRATION_MODE: 'role', SERVICE_DID: `0x${'ab'.repeat(32)}` })).toThrow(
            /SERVICE_DID: must not be set with REGISTRATION_MODE=role/
        )
    })

    it('GIVEN the same port for the operator and the public side WHEN loading THEN refuses to start', () => {
        expect(() => loadConfig({ OPERATOR_TOKEN: TOKEN, OPERATOR_PORT: '9000', PUBLIC_PORT: '9000' })).toThrow(
            /PUBLIC_PORT: must differ from OPERATOR_PORT/
        )
    })
})

describe('loadConfig operator token from a secret file', () => {
    const dirs: string[] = []
    const secretFile = (content: string) => {
        const dir = mkdtempSync(join(tmpdir(), 'operator-token-'))
        dirs.push(dir)
        const path = join(dir, 'operator_token')
        writeFileSync(path, content)
        return path
    }

    afterEach(() => {
        for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    })

    it('GIVEN OPERATOR_TOKEN_FILE WHEN loading THEN reads the token from the file, without its trailing newline', () => {
        const config = loadConfig({ OPERATOR_TOKEN_FILE: secretFile(`${TOKEN}\n`) })

        expect(config.OPERATOR_TOKEN).toBe(TOKEN)
        expect(config).not.toHaveProperty('OPERATOR_TOKEN_FILE')
    })

    it('GIVEN both OPERATOR_TOKEN and OPERATOR_TOKEN_FILE WHEN loading THEN refuses to pick one', () => {
        expect(() => loadConfig({ OPERATOR_TOKEN: TOKEN, OPERATOR_TOKEN_FILE: secretFile(TOKEN) })).toThrow(
            /set either OPERATOR_TOKEN or OPERATOR_TOKEN_FILE, not both/
        )
    })

    it('GIVEN an OPERATOR_TOKEN_FILE that does not exist WHEN loading THEN says which file it could not read', () => {
        expect(() => loadConfig({ OPERATOR_TOKEN_FILE: '/run/secrets/missing' })).toThrow(
            /OPERATOR_TOKEN_FILE: cannot read \/run\/secrets\/missing \(ENOENT\)/
        )
    })

    it('GIVEN a short token in the file WHEN loading THEN rejects it without echoing the value', () => {
        const secret = 'short-secret-value'

        expect(() => loadConfig({ OPERATOR_TOKEN_FILE: secretFile(secret) })).toThrow(
            /OPERATOR_TOKEN: must be at least 32 characters/
        )
        expect(() => loadConfig({ OPERATOR_TOKEN_FILE: secretFile(secret) })).not.toThrow(new RegExp(secret))
    })

    it('GIVEN no token at all WHEN loading THEN explains how to provide it', () => {
        expect(() => loadConfig({})).toThrow(/OPERATOR_TOKEN: required: mount it as a secret and set OPERATOR_TOKEN_FILE/)
    })
})

describe('loadConfig chain connection', () => {
    const CHAIN = {
        OPERATOR_TOKEN: TOKEN,
        RPC_URL: 'https://rpc.example/0123456789abcdef',
        EVIDENCE_CONTRACT_ADDRESS: '0x00000000000000000000000000000000000015BE',
        SERVICE_DID: 'did:isbe:svc:uc-pre:z1WbDpAk4LStSjZk6UMkK1nbKmsE:1',
        KEYSTORE_PATH: '/run/secrets/stamp_keystore',
        KEYSTORE_PASSWORD_FILE: '/run/secrets/stamp_keystore_password',
    }

    it('GIVEN no chain settings WHEN loading THEN leaves them all to the setup assistant, with the keystore in /secrets', () => {
        const config = loadConfig({ OPERATOR_TOKEN: TOKEN })

        expect(chainOverrides(config)).toEqual({})
        expect(config.KEYSTORE_PATH).toBe('/secrets/stamp.keystore.json')
        expect(config.KEYSTORE_PASSWORD_FILE).toBe('/secrets/keystore.password')
    })

    it('GIVEN every chain setting WHEN loading THEN fixes them for the setup assistant', () => {
        expect(chainOverrides(loadConfig(CHAIN))).toEqual({
            rpcUrl: CHAIN.RPC_URL,
            contractAddress: CHAIN.EVIDENCE_CONTRACT_ADDRESS,
            serviceDid: parseServiceDid(CHAIN.SERVICE_DID),
        })
    })

    it('GIVEN only some chain settings WHEN loading THEN fixes those and leaves the rest to the setup assistant', () => {
        expect(chainOverrides(loadConfig({ OPERATOR_TOKEN: TOKEN, EVIDENCE_CONTRACT_ADDRESS: CHAIN.EVIDENCE_CONTRACT_ADDRESS }))).toEqual({
            contractAddress: CHAIN.EVIDENCE_CONTRACT_ADDRESS,
        })
    })

    it('GIVEN no Service DID WHEN loading THEN has no override, to remember or discover it', () => {
        const { SERVICE_DID: _, ...withoutServiceDid } = CHAIN

        expect(chainOverrides(loadConfig(withoutServiceDid))).not.toHaveProperty('serviceDid')
    })

    it('GIVEN the Service DID as bytes32 WHEN loading THEN fixes it', () => {
        const bytes32 = parseServiceDid(CHAIN.SERVICE_DID).bytes32

        expect(chainOverrides(loadConfig({ ...CHAIN, SERVICE_DID: bytes32 }))?.serviceDid).toEqual(parseServiceDid(bytes32))
    })

    it.each([
        ['an entity DID', 'did:isbe:uc-pre:z1WbDpAk4LStSjZk6UMkK1nbKmsE'],
        ['a short hex value', '0x1234'],
    ])('GIVEN %s as Service DID WHEN loading THEN rejects it', (_, value) => {
        expect(() => loadConfig({ ...CHAIN, SERVICE_DID: value })).toThrow(/SERVICE_DID: must be did:isbe:svc/)
    })

    it('GIVEN an expected chain id WHEN loading THEN requires it', () => {
        expect(chainOverrides(loadConfig({ ...CHAIN, CHAIN_ID: '11073' }))?.chainId).toBe(11073)
        expect(() => loadConfig({ ...CHAIN, CHAIN_ID: 'dev' })).toThrow(/CHAIN_ID/)
    })

    it('GIVEN a DID network WHEN loading THEN fixes it', () => {
        expect(chainOverrides(loadConfig({ ...CHAIN, DID_NETWORK: 'uc-pre' }))?.didNetwork).toBe('uc-pre')
    })

    it('GIVEN an unknown DID network WHEN loading THEN rejects it', () => {
        expect(() => loadConfig({ ...CHAIN, DID_NETWORK: 'uc-test' })).toThrow(/DID_NETWORK: must be uc, uc-pre or uc-dev/)
    })

    it('GIVEN a malformed contract address WHEN loading THEN rejects it', () => {
        expect(() => loadConfig({ ...CHAIN, EVIDENCE_CONTRACT_ADDRESS: '0x123' })).toThrow(/EVIDENCE_CONTRACT_ADDRESS/)
    })

    it('GIVEN an invalid RPC URL WHEN loading THEN rejects it without echoing the value', () => {
        const error = (() => {
            try {
                loadConfig({ ...CHAIN, RPC_URL: 'not a url secret-key' })
            } catch (caught) {
                return caught as Error
            }
            return null
        })()

        expect(error?.message).toMatch(/RPC_URL: must be a URL/)
        expect(error?.message).not.toContain('secret-key')
    })
})

describe('loadConfig with compose-style empty variables', () => {
    it('GIVEN exactly the variables docker-compose passes, unset in .env WHEN loading THEN applies the defaults', () => {
        const fromCompose = {
            OPERATOR_TOKEN: TOKEN,
            LOG_LEVEL: 'debug',
            VERIFICATION_BASE_URL: '',
            EXPLORER_TX_URL: '',
            INCLUSION_TIMEOUT_MS: '',
            MAX_SUBMISSION_ATTEMPTS: '',
            RETRY_INTERVAL_MS: '',
            MAX_UPLOAD_BYTES: '',
            RPC_URL: '',
            EVIDENCE_CONTRACT_ADDRESS: '',
            STAMP_POSITION: '',
            PUBLIC_BASE_URL: '',
        }

        const config = loadConfig(fromCompose)

        expect(config).toMatchObject({
            LOG_LEVEL: LOG_LEVEL.DEBUG,
            INCLUSION_TIMEOUT_MS: 60_000,
            MAX_SUBMISSION_ATTEMPTS: 5,
            RETRY_INTERVAL_MS: 60_000,
            RETRY_BACKOFF_MAX_MS: 30 * 60_000,
            MAX_UPLOAD_BYTES: 50 * 1024 * 1024,
        })
        expect(config.EXPLORER_TX_URL).toBeUndefined()
        // Unset: the portal comes with the ISBE network.
        expect(config.VERIFICATION_BASE_URL).toBeUndefined()
        // Unset: the settings page decides, so an installation without .env is not fixed.
        expect(config.STAMP_POSITION).toBeUndefined()
        expect(config.PUBLIC_BASE_URL).toBeUndefined()
    })
})

describe('settingsOverrides', () => {
    it('GIVEN stamp and public endpoint values in .env WHEN reading the overrides THEN fixes exactly those', () => {
        const config = loadConfig({ OPERATOR_TOKEN: TOKEN, STAMP_POSITION: 'top-right', PUBLIC_BASE_URL: 'https://evidence.example/isbe/' })

        expect(settingsOverrides(config)).toEqual({ stampPosition: 'top-right', publicBaseUrl: 'https://evidence.example/isbe' })
        expect(settingsOverrides(loadConfig({ OPERATOR_TOKEN: TOKEN }))).toEqual({})
    })

    it('GIVEN a public address over plain http or with a query WHEN loading THEN refuses to start', () => {
        expect(() => loadConfig({ OPERATOR_TOKEN: TOKEN, PUBLIC_BASE_URL: 'http://evidence.example' })).toThrow(/PUBLIC_BASE_URL/)
        expect(() => loadConfig({ OPERATOR_TOKEN: TOKEN, PUBLIC_BASE_URL: 'https://evidence.example/?k=1' })).toThrow(/PUBLIC_BASE_URL/)
    })
})
