import { readFile } from 'node:fs/promises'
import { Wallet, type Provider } from 'ethers'

/**
 * Loads Stamp's signing key from an encrypted JSON keystore. The password is read
 * from a file (a mounted secret), so it never appears in the environment or the logs.
 */
export async function loadKeystoreSigner(
    keystorePath: string,
    passwordFile: string,
    provider: Provider | null = null
): Promise<Wallet> {
    const [keystore, password] = await Promise.all([
        readFile(keystorePath, 'utf8'),
        readFile(passwordFile, 'utf8'),
    ])
    const wallet = await Wallet.fromEncryptedJson(keystore, password.trim())
    return new Wallet(wallet.privateKey, provider)
}
