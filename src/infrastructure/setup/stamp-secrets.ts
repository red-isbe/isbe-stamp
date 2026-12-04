import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Wallet } from 'ethers'

export const SECRET_ORIGIN = {
    /** Made now, at this start. */
    CREATED: 'created',
    /** Already there: never replaced. */
    EXISTING: 'existing',
} as const

export type SecretOrigin = (typeof SECRET_ORIGIN)[keyof typeof SECRET_ORIGIN]

export interface StampKeyFiles {
    keystorePath: string
    passwordPath: string
}

export interface StampKey {
    address: string
    /** Uncompressed secp256k1 public key, 0x04…, as the Service DID API takes it. */
    publicKey: string
    origin: SecretOrigin
    /** When the keystore file was written. */
    createdAt: string
}

/**
 * Writes a secret only if the file does not exist yet ('wx'): two starts racing, or a
 * key restored by hand meanwhile, never lose a key.
 */
function writeNew(path: string, content: string): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, content, { mode: 0o600, flag: 'wx' })
}

/**
 * Stamp key: the existing encrypted keystore, or a new one with a random password
 * when there is none. It never replaces a key, and refuses when only one of the two files
 * exists, since creating the other would leave a key nobody can decrypt.
 */
export async function ensureStampKey(files: StampKeyFiles): Promise<StampKey> {
    const { keystorePath, passwordPath } = files
    const hasKeystore = existsSync(keystorePath)
    const hasPassword = existsSync(passwordPath)
    const legacyKeystorePath = join(dirname(keystorePath), 'gateway.keystore.json')
    if (!hasKeystore && hasPassword && existsSync(legacyKeystorePath)) {
        // Installed as ISBE Evidence Gateway: same key, older file name.
        throw new Error(`Found ${legacyKeystorePath} from ISBE Evidence Gateway: rename it to ${keystorePath} (do not remove ${passwordPath})`)
    }
    if (hasKeystore !== hasPassword) {
        throw new Error(`Only one of ${keystorePath} and ${passwordPath} exists: restore the other one or remove both`)
    }
    let wallet: Wallet
    let origin: SecretOrigin
    if (hasKeystore) {
        const decrypted = await Wallet.fromEncryptedJson(readFileSync(keystorePath, 'utf8'), readFileSync(passwordPath, 'utf8').trim())
        wallet = new Wallet(decrypted.privateKey)
        origin = SECRET_ORIGIN.EXISTING
    } else {
        const password = randomBytes(32).toString('hex')
        wallet = new Wallet(Wallet.createRandom().privateKey)
        // Password first: a crash in between leaves a password without key, which the next
        // start reports instead of silently creating a second key.
        writeNew(passwordPath, password)
        writeNew(keystorePath, await wallet.encrypt(password))
        origin = SECRET_ORIGIN.CREATED
    }
    return {
        address: wallet.address,
        publicKey: wallet.signingKey.publicKey,
        origin,
        createdAt: statSync(keystorePath).mtime.toISOString(),
    }
}

/** The operator access token, created once when its file does not exist. */
export function ensureOperatorToken(path: string): SecretOrigin {
    if (existsSync(path)) return SECRET_ORIGIN.EXISTING
    writeNew(path, randomBytes(32).toString('hex'))
    return SECRET_ORIGIN.CREATED
}
