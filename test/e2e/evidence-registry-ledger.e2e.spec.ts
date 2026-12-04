import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { Contract, JsonRpcProvider, Wallet, ZeroHash } from 'ethers'
import { INCLUSION_OUTCOME } from '../../src/application/ports/evidence-ledger.js'
import { toSha256Hex } from '../../src/domain/hash.js'
import { parseServiceDid } from '../../src/infrastructure/identity/isbe-did.js'
import { EVIDENCE_REGISTRY_ABI, EvidenceRegistryLedger } from '../../src/infrastructure/ledger/evidence-registry-ledger.js'
import { loadKeystoreSigner } from '../../src/infrastructure/ledger/keystore-signer.js'
import { RegistryServiceDidDirectory, SERVICE_DID_ORIGIN, chooseServiceDid } from '../../src/infrastructure/ledger/service-did-discovery.js'

/**
 * Runs against a real network only when configured. The keystore key must be the current
 * key of an active Service DID whose controller entity is onboarded in the registry at
 * E2E_V2_CONTRACT, e.g.:
 *   E2E_V2_RPC_URL=http://127.0.0.1:8545 E2E_V2_CONTRACT=0x... \
 *   E2E_V2_SERVICE_DID=did:isbe:svc:uc-pre:z1...:1 \
 *   E2E_V2_KEYSTORE=local-secrets/stamp.keystore.json \
 *   E2E_V2_KEYSTORE_PASSWORD_FILE=local-secrets/keystore.password npx vitest run test/e2e
 */
const env = {
    rpcUrl: process.env.E2E_V2_RPC_URL,
    contract: process.env.E2E_V2_CONTRACT,
    serviceDid: process.env.E2E_V2_SERVICE_DID,
    keystore: process.env.E2E_V2_KEYSTORE,
    passwordFile: process.env.E2E_V2_KEYSTORE_PASSWORD_FILE,
}
const configured = Object.values(env).every((value) => value !== undefined && value !== '')
const TIMEOUT = 120_000

describe.skipIf(!configured)('EvidenceRegistryLedger against a real network', () => {
    async function setup() {
        const provider = new JsonRpcProvider(env.rpcUrl, undefined, { batchMaxCount: 1 })
        const signer = await loadKeystoreSigner(env.keystore as string, env.passwordFile as string, provider)
        const ledger = await EvidenceRegistryLedger.connect(signer, env.contract as string, parseServiceDid(env.serviceDid as string))
        const { did, serviceDid } = ledger
        if (did === null || serviceDid === null) throw new Error('Expected a Service DID ledger')
        return { signer, did, serviceDid, ledger }
    }
    const freshHash = () => toSha256Hex(`0x${randomBytes(32).toString('hex')}`)

    it('GIVEN an onboarded entity and its Service DID key WHEN connecting THEN learns the full entity and Service DIDs from the chain', { timeout: TIMEOUT }, async () => {
        const { signer, did, ledger, serviceDid } = await setup()
        const contract = new Contract(env.contract as string, EVIDENCE_REGISTRY_ABI, signer)

        const [resolved, , alreadyRegistered] = await contract
            .getFunction('registerEvidence')
            .staticCall(serviceDid.bytes32, freshHash(), ZeroHash)

        expect(did.text).toMatch(/^did:isbe:(uc|uc-pre|uc-dev):z/)
        expect(resolved).toBe(did.bytes32)
        expect(ledger.issuerDid).toBe(did.text)
        expect(serviceDid.text).toBe(`${did.text.replace('did:isbe:', 'did:isbe:svc:')}:${serviceDid.nonce}`)
        expect(serviceDid.bytes32).toBe(parseServiceDid(serviceDid.text).bytes32)
        expect(alreadyRegistered).toBe(false)
    })

    it('GIVEN a registry with the address index WHEN discovering by the Stamp key THEN finds its Service DID', { timeout: TIMEOUT }, async () => {
        const { signer, serviceDid } = await setup()

        const choice = await chooseServiceDid({
            configured: null,
            persisted: null,
            directory: new RegistryServiceDidDirectory(signer),
            signerAddress: await signer.getAddress(),
        })

        expect(choice).toEqual({ serviceDid: parseServiceDid(parseServiceDid(env.serviceDid as string).bytes32), origin: SERVICE_DID_ORIGIN.DISCOVERED })
    })

    it('GIVEN a key that backs no Service DID WHEN discovering THEN asks to register it', { timeout: TIMEOUT }, async () => {
        const provider = new JsonRpcProvider(env.rpcUrl, undefined, { batchMaxCount: 1 })
        const stranger = Wallet.createRandom(provider)

        await expect(
            chooseServiceDid({ configured: null, persisted: null, directory: new RegistryServiceDidDirectory(provider), signerAddress: stranger.address })
        ).rejects.toThrow(`No active Service DID has the Stamp key ${stranger.address}`)
    })

    it('GIVEN a key that is not the Service DID key WHEN connecting THEN refuses naming both keys', { timeout: TIMEOUT }, async () => {
        const provider = new JsonRpcProvider(env.rpcUrl, undefined, { batchMaxCount: 1 })
        const stranger = Wallet.createRandom(provider)

        await expect(EvidenceRegistryLedger.connect(stranger, env.contract as string, parseServiceDid(env.serviceDid as string))).rejects.toThrow(
            `but the keystore key is ${stranger.address}`
        )
    })

    it('GIVEN a key that is not the Service DID key WHEN the contract is called directly THEN reverts with SignerNotServiceKey', { timeout: TIMEOUT }, async () => {
        const provider = new JsonRpcProvider(env.rpcUrl, undefined, { batchMaxCount: 1 })
        const stranger = Wallet.createRandom(provider)
        const serviceDid = parseServiceDid(env.serviceDid as string).bytes32
        const contract = new Contract(env.contract as string, EVIDENCE_REGISTRY_ABI, stranger)

        await expect(contract.getFunction('registerEvidence').staticCall(serviceDid, freshHash(), ZeroHash)).rejects.toMatchObject({
            revert: { name: 'SignerNotServiceKey', args: [serviceDid, stranger.address] },
        })
    })

    it('GIVEN a Service DID never registered WHEN connecting THEN refuses as not active', { timeout: TIMEOUT }, async () => {
        const { signer, serviceDid } = await setup()

        await expect(EvidenceRegistryLedger.connect(signer, env.contract as string, parseServiceDid(freshHash()))).rejects.toThrow(/is not active/)
    })

    it('GIVEN a new hash WHEN registered with a chained child THEN both are found with their own transactions', { timeout: TIMEOUT }, async () => {
        const { ledger, signer, did, serviceDid } = await setup()
        const original = freshHash()
        const stamped = freshHash()

        const first = await ledger.awaitInclusion((await ledger.submitRegistration(original, null)).transactionHash, 60_000)
        const second = await ledger.awaitInclusion((await ledger.submitRegistration(stamped, original)).transactionHash, 60_000)

        expect(first.outcome).toBe(INCLUSION_OUTCOME.INCLUDED)
        expect(second.outcome).toBe(INCLUSION_OUTCOME.INCLUDED)
        expect(await ledger.findOwnRegistration(original)).toEqual({ ...first.inclusion, parentHash: null })
        expect(await ledger.findOwnRegistration(stamped)).toEqual({ ...second.inclusion, parentHash: original })
        const contract = new Contract(env.contract as string, EVIDENCE_REGISTRY_ABI, signer)
        const record = await contract.getFunction('getEvidenceRecord').staticCall(stamped, did.bytes32)
        expect(record.parentHash).toBe(original)
        expect(record.signer).toBe(await signer.getAddress())
        expect(second.inclusion?.signer).toBe(await signer.getAddress())
        const receipt = await signer.provider?.getTransactionReceipt(second.inclusion?.transactionHash as string)
        const event = receipt?.logs.map((log) => contract.interface.parseLog(log)).find((parsed) => parsed?.name === 'EvidenceRegistered')
        expect(event?.args.serviceDid).toBe(serviceDid.bytes32)
        expect(event?.args.did).toBe(did.bytes32)
    })

    it('GIVEN an already registered hash WHEN sent again THEN resolves to the ORIGINAL transaction', { timeout: TIMEOUT }, async () => {
        const { ledger, serviceDid } = await setup()
        const hash = freshHash()
        const first = await ledger.awaitInclusion((await ledger.submitRegistration(hash, null)).transactionHash, 60_000)

        const resent = await ledger.submitRegistration(hash, null)
        const again = await ledger.awaitInclusion(resent.transactionHash, 60_000)

        expect(resent.transactionHash).not.toBe(first.inclusion?.transactionHash)
        expect(again).toEqual(first)
    })

    it('GIVEN a parent never registered WHEN registering a child THEN fails with the decoded reason', { timeout: TIMEOUT }, async () => {
        const { ledger, serviceDid } = await setup()

        await expect(ledger.submitRegistration(freshHash(), freshHash())).rejects.toThrow(/ParentNotRegistered/)
    })
})
