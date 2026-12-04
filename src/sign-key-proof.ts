// Signs the Stamp key's consent to be bound to a Service DID, offline:
//   docker compose run --rm -T sign-key-proof < proof-context.json > key-proof.json
// Reads the proof context the Service DID API returned and the Stamp keystore from the
// secrets folder (argument); writes the keyProof to stdout and what it signed to stderr.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describeKeyBindingProof, signKeyBindingProof, type KeyBindingProofContext } from './infrastructure/identity/key-binding-proof.js'
import { loadKeystoreSigner } from './infrastructure/ledger/keystore-signer.js'

async function main(): Promise<void> {
    const dir = resolve(process.argv[2] ?? 'local-secrets')
    const context = JSON.parse(readFileSync(0, 'utf8')) as KeyBindingProofContext
    const wallet = await loadKeystoreSigner(join(dir, 'stamp.keystore.json'), join(dir, 'keystore.password'))
    const proof = await signKeyBindingProof(context, wallet)
    console.error(`Signed: ${describeKeyBindingProof(context)}`)
    console.log(JSON.stringify(proof))
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
})
