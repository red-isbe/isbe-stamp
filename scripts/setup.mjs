#!/usr/bin/env node
// One-time setup, run inside Stamp image: `docker compose run --rm setup`.
// Creates what Stamp needs in local-secrets/ and never overwrites anything:
//   - stamp.keystore.json + keystore.password: Stamp key, encrypted (scrypt);
//   - operator.token: the access token for the operator UI and API.
// Running it again shows the Stamp key details again.
import { randomBytes } from 'node:crypto'
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Wallet } from 'ethers'

// Stamp runs as uid 1000 (user `node`) and must be able to read these files.
const STAMP_UID = 1000
const dir = resolve(process.argv[2] ?? 'local-secrets')
const keystorePath = join(dir, 'stamp.keystore.json')
const passwordPath = join(dir, 'keystore.password')
const tokenPath = join(dir, 'operator.token')

function writeSecret(path, content) {
    writeFileSync(path, content, { mode: 0o600, flag: 'wx' })
    if (process.getuid?.() === 0) chownSync(path, STAMP_UID, STAMP_UID)
}

mkdirSync(dir, { recursive: true })
chmodSync(dir, 0o700)
if (process.getuid?.() === 0) chownSync(dir, STAMP_UID, STAMP_UID)

console.log('\nISBE Stamp · setup\n')

let wallet
if (existsSync(keystorePath) && existsSync(passwordPath)) {
    wallet = await Wallet.fromEncryptedJson(readFileSync(keystorePath, 'utf8'), readFileSync(passwordPath, 'utf8').trim())
    console.log('Stamp key: already created.')
} else if (existsSync(passwordPath) && existsSync(join(dir, 'gateway.keystore.json'))) {
    console.error(`Found ${join(dir, 'gateway.keystore.json')} from ISBE Evidence Gateway: rename it to ${keystorePath} (do not remove ${passwordPath}).`)
    process.exit(1)
} else if (existsSync(keystorePath) || existsSync(passwordPath)) {
    console.error(`Only one of ${keystorePath} and ${passwordPath} exists: restore the other one or remove both.`)
    process.exit(1)
} else {
    const password = randomBytes(32).toString('hex')
    wallet = Wallet.createRandom()
    writeSecret(passwordPath, password)
    writeSecret(keystorePath, await wallet.encrypt(password))
    console.log('Stamp key: created.')
}
console.log(`  Public key: ${wallet.signingKey.publicKey}`)
console.log(`  Address:    ${wallet.address}`)
console.log('  Send both to whoever manages your entity\'s DID: they register the public key as')
console.log('  Stamp\'s Service DID, and the address needs balance for network fees.\n')

if (existsSync(tokenPath)) {
    console.log('Operator access token: already created (local-secrets/operator.token).\n')
} else {
    const token = randomBytes(32).toString('hex')
    writeSecret(tokenPath, token)
    console.log('Operator access token: created. Keep it safe, for example in a password manager:')
    console.log(`  ${token}`)
    console.log('  You will use it to sign in to the operator page. It is shown only now;')
    console.log('  it stays in local-secrets/operator.token.\n')
}
