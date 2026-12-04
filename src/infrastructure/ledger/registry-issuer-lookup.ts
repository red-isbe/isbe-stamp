import { OWNER_KIND, type EvidenceRegistryReader, type RecordOwner } from '../../application/ports/evidence-registry-reader.js'
import type { IssuerRecord, IssuerRecordLookup, RecordedIssuer } from '../../application/ports/issuer-record-lookup.js'
import type { Sha256Hex } from '../../domain/hash.js'
import { parseIsbeDid } from '../identity/isbe-did.js'

/** Reads the record through the read-only registry view, which sees every identity. */
export class RegistryIssuerLookup implements IssuerRecordLookup {
    constructor(private readonly reader: () => Promise<EvidenceRegistryReader>) {}

    async findRegistrationOf(hash: Sha256Hex, issuer: RecordedIssuer): Promise<IssuerRecord | null> {
        const owner = ownerOf(issuer)
        if (owner === null) return null
        const record = await (await this.reader()).recordOf(hash, owner)
        if (record === null) return null
        const { transactionHash, blockNumber, registeredAt, signer } = record
        return { transactionHash, blockNumber, registeredAt, signer }
    }
}

function ownerOf(issuer: RecordedIssuer): RecordOwner | null {
    if (issuer.issuerDid !== null) return { kind: OWNER_KIND.DID, didBytes32: parseIsbeDid(issuer.issuerDid).bytes32 }
    if (issuer.issuerAccount !== null) return { kind: OWNER_KIND.ACCOUNT, account: issuer.issuerAccount }
    return null
}
