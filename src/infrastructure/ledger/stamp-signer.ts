import type { Provider, Signer } from 'ethers'
import { loadKeystoreSigner } from './keystore-signer.js'

export interface StampSignerSettings {
    keystorePath: string
    keystorePasswordFile: string
}

/**
 * The only place that decides where Stamp's signing key lives. The ledger adapters
 * depend on ethers' abstract Signer, never on a Wallet, so an HSM, PKCS#11 or KMS backend
 * is a new Signer implementation chosen here, with nothing else to change.
 *
 * Today: encrypted JSON keystore with its password in a mounted secret file.
 */
export async function createStampSigner(settings: StampSignerSettings, provider: Provider): Promise<Signer> {
    return loadKeystoreSigner(settings.keystorePath, settings.keystorePasswordFile, provider)
}
