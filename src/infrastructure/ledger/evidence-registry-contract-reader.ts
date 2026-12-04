import { Contract, ZeroHash, getAddress, isCallException, type DeferredTopicFilter, type EventLog, type Provider } from 'ethers'
import { OWNER_KIND, type EvidenceRegistryReader, type OnChainEvidence, type OnChainEvidencePage, type RecordOwner } from '../../application/ports/evidence-registry-reader.js'
import type { Sha256Hex } from '../../domain/hash.js'
import { isbeDidFromBytes32, parseIsbeDid, type DidNetwork } from '../identity/isbe-did.js'
import { DID_REGISTRY_ABI, DID_REGISTRY_ADDRESS, EVIDENCE_REGISTRY_ABI } from './evidence-registry-ledger.js'

/** getEvidenceRecords never returns more than this per page, whatever the caller asks. */
export const MAX_PAGE_LENGTH = 50

interface RawRecord {
    signer: string
    blockNumber: bigint
    timestamp: bigint
    parentHash: string
}

/**
 * EvidenceRegistryReader over EvidenceRegistry, through a plain provider: no key, no
 * Service DID. The same hash may have one record per entity DID and one per account
 * (uniqueness is per (hash, identity)); both lists are read as the contract returns them and
 * every record keeps its kind, so an account is never shown as a DID.
 */
export class EvidenceRegistryContractReader implements EvidenceRegistryReader {
    private readonly contract: Contract
    private readonly registry: Contract
    private readonly didTexts = new Map<string, string | null>()

    constructor(provider: Provider, contractAddress: string, private readonly didNetwork?: DidNetwork) {
        this.contract = new Contract(contractAddress, EVIDENCE_REGISTRY_ABI, provider)
        this.registry = new Contract(DID_REGISTRY_ADDRESS, DID_REGISTRY_ABI, provider)
    }

    async records(hash: Sha256Hex, pageIndex: number, pageLength: number): Promise<OnChainEvidencePage> {
        const length = Math.min(Math.max(pageLength, 1), MAX_PAGE_LENGTH)
        const [didCount, accountCount] = await Promise.all([
            this.contract.getFunction('getEvidenceRecordsCount').staticCall(hash) as Promise<bigint>,
            this.accountRecordsCount(hash),
        ])
        const dids = Number(didCount)
        const total = dids + accountCount
        const start = pageIndex * length
        if (total === 0 || start >= total) return { total, records: [] }
        const end = Math.min(start + length, total)

        const records: Promise<OnChainEvidence>[] = []
        if (start < dids) {
            // Same page geometry as the contract: page pageIndex is exactly [start, start + length).
            const [ids, raw] = (await this.contract.getFunction('getEvidenceRecords').staticCall(hash, pageIndex, length)) as [string[], RawRecord[]]
            ids.forEach((did, index) => records.push(this.completeDid(hash, did, raw[index] as RawRecord)))
        }
        if (end > dids) {
            const [accounts, raw] = await this.accountSlice(hash, Math.max(start - dids, 0), end - dids, length)
            accounts.forEach((account, index) => records.push(this.completeAccount(hash, account, raw[index] as RawRecord)))
        }
        return { total, records: await Promise.all(records) }
    }

    async recordOf(hash: Sha256Hex, owner: RecordOwner): Promise<OnChainEvidence | null> {
        if (owner.kind === OWNER_KIND.ACCOUNT) {
            let record: RawRecord
            try {
                record = (await this.contract.getFunction('getEvidenceRecordByAccount').staticCall(hash, owner.account)) as RawRecord
            } catch (error) {
                // A registry without the role flow has no account records.
                if (isCallException(error)) return null
                throw error
            }
            return record.blockNumber === 0n ? null : this.completeAccount(hash, owner.account, record)
        }
        const record = (await this.contract.getFunction('getEvidenceRecord').staticCall(hash, owner.didBytes32)) as RawRecord
        if (record.blockNumber === 0n) return null
        return this.completeDid(hash, owner.didBytes32, record)
    }

    /** Zero on a registry deployed before the role flow (no getAccountEvidenceRecordsCount). */
    private async accountRecordsCount(hash: Sha256Hex): Promise<number> {
        try {
            return Number((await this.contract.getFunction('getAccountEvidenceRecordsCount').staticCall(hash)) as bigint)
        } catch (error) {
            if (isCallException(error)) return 0
            throw error
        }
    }

    /** Account records [from, to), read with the contract's page geometry (at most two pages). */
    private async accountSlice(hash: Sha256Hex, from: number, to: number, length: number): Promise<[string[], RawRecord[]]> {
        const accounts: string[] = []
        const records: RawRecord[] = []
        const firstPage = Math.floor(from / length)
        const lastPage = Math.floor((to - 1) / length)
        for (let page = firstPage; page <= lastPage; page++) {
            const [pageAccounts, pageRecords] = (await this.contract.getFunction('getAccountEvidenceRecords').staticCall(hash, page, length)) as [string[], RawRecord[]]
            accounts.push(...pageAccounts)
            records.push(...pageRecords)
        }
        const offset = from - firstPage * length
        return [accounts.slice(offset, offset + (to - from)), records.slice(offset, offset + (to - from))]
    }

    private async completeDid(hash: Sha256Hex, didBytes32: string, record: RawRecord): Promise<OnChainEvidence> {
        const filter = this.contract.filters.EvidenceRegistered?.(hash, didBytes32)
        const [did, event] = await Promise.all([this.didText(didBytes32), this.event(filter, Number(record.blockNumber))])
        return {
            ownerKind: OWNER_KIND.DID,
            didBytes32: didBytes32.toLowerCase(),
            did,
            account: null,
            ...this.common(record),
            transactionHash: event?.transactionHash ?? null,
            serviceDid: event === null ? null : ((event.args.getValue('serviceDid') as string | undefined) ?? null),
        }
    }

    private async completeAccount(hash: Sha256Hex, account: string, record: RawRecord): Promise<OnChainEvidence> {
        const filter = this.contract.filters.EvidenceRegisteredByAccount?.(hash, account)
        const event = await this.event(filter, Number(record.blockNumber))
        return {
            ownerKind: OWNER_KIND.ACCOUNT,
            didBytes32: null,
            did: null,
            account: getAddress(account),
            ...this.common(record),
            transactionHash: event?.transactionHash ?? null,
            serviceDid: null,
        }
    }

    private common(record: RawRecord) {
        return {
            signer: record.signer,
            blockNumber: BigInt(record.blockNumber),
            registeredAt: new Date(Number(record.timestamp) * 1000),
            parentHash: record.parentHash === ZeroHash ? null : (record.parentHash.toLowerCase() as Sha256Hex),
        }
    }

    /** The event is emitted once per (hash, identity), in the block the record stores. */
    private async event(filter: DeferredTopicFilter | undefined, block: number): Promise<EventLog | null> {
        if (filter === undefined) return null
        try {
            const [event] = (await this.contract.queryFilter(filter, block, block)) as EventLog[]
            return event ?? null
        } catch {
            // eth_getLogs may be filtered by the RPC gateway: the record stands without it.
            return null
        }
    }

    /** did:isbe of a bytes32, from its DID document id or the configured network. */
    private async didText(didBytes32: string): Promise<string | null> {
        const key = didBytes32.toLowerCase()
        if (this.didTexts.has(key)) return this.didTexts.get(key) ?? null
        let text: string | null = null
        try {
            const { baseDocument } = (await this.registry.getFunction('getDidDocument').staticCall(didBytes32)) as { baseDocument: string }
            const id = (JSON.parse(baseDocument) as { id?: unknown }).id
            if (typeof id === 'string' && parseIsbeDid(id).bytes32.toLowerCase() === key) text = id
        } catch {
            text = null
        }
        if (text === null && this.didNetwork !== undefined) {
            try {
                text = isbeDidFromBytes32(didBytes32, this.didNetwork).text
            } catch {
                text = null
            }
        }
        this.didTexts.set(key, text)
        return text
    }
}
