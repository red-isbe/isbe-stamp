import { beforeEach, describe, expect, it } from 'vitest'
import type { EvidenceRepository } from '../../src/application/ports/evidence-repository.js'
import {
    REGISTRATION_KIND,
    STAMP_SKIP_REASON,
    STAMP_STATUS,
    draftRegistration,
    skipStamp,
    markFailed,
    markIncluded,
    markSubmitted,
    type EvidenceDocument,
} from '../../src/domain/evidence.js'
import { toSha256Hex } from '../../src/domain/hash.js'
import { PDF_SIGNATURE_STATE, STAMP_POLICY } from '../../src/domain/stamp-policy.js'

const hash = (digit: string) => toSha256Hex(`0x${digit.repeat(64)}`)

export function documentFixture(id: string, originalHash: string, createdAt: string): EvidenceDocument {
    return {
        id,
        fileName: `${id}.pdf`,
        issuerDid: 'did:isbe:uc-dev:z1Entity',
        issuerAccount: null,
        signatureState: PDF_SIGNATURE_STATE.UNSIGNED,
        stampPolicy: STAMP_POLICY.VISUAL_STAMP,
        stampStatus: STAMP_STATUS.PENDING,
        stampSkipReason: null,
        original: draftRegistration(REGISTRATION_KIND.ORIGINAL, hash(originalHash)),
        stamped: null,
        createdAt: new Date(createdAt),
    }
}

const SUBMITTED_AT = new Date('2026-10-05T09:59:00Z')

const INCLUSION = {
    transactionHash: `0x${'f'.repeat(64)}`,
    // Above Number.MAX_SAFE_INTEGER: block numbers must round-trip as bigint.
    blockNumber: 9_007_199_254_740_993n,
    registeredAt: new Date('2026-10-05T10:00:00Z'),
    signer: `0x${'a'.repeat(40)}`,
}

/** Behaviour every EvidenceRepository must share, so the in-memory fake cannot drift. */
export function evidenceRepositoryContract(name: string, create: () => EvidenceRepository) {
    describe(`${name} (EvidenceRepository contract)`, () => {
        let repository: EvidenceRepository

        beforeEach(() => {
            repository = create()
        })

        it('GIVEN a complete document WHEN saved THEN is found by original and stamped hash, unchanged', async () => {
            const base = documentFixture('doc-1', 'a', '2026-10-05T09:00:00Z')
            const original = markIncluded(markSubmitted(base.original, INCLUSION.transactionHash, SUBMITTED_AT, 7), INCLUSION)
            const stamped = markIncluded(
                markSubmitted(draftRegistration(REGISTRATION_KIND.STAMPED, hash('b'), hash('a')), '0x2', SUBMITTED_AT),
                { ...INCLUSION, transactionHash: '0x2' }
            )
            const document: EvidenceDocument = {
                ...base,
                stampStatus: STAMP_STATUS.STAMPED,
                original: { ...original, publishedUrl: 'https://docs.example/a.pdf' },
                stamped: { ...stamped, publishedAt: new Date('2026-10-06T08:00:00Z') },
            }

            await repository.save(document)

            expect(await repository.findByHash(hash('a'))).toEqual(document)
            expect(await repository.findByHash(hash('b'))).toEqual(document)
        })

        it('GIVEN a document attributed to an account (role mode) WHEN saved THEN keeps the account and no DID', async () => {
            const document = { ...documentFixture('doc-account', 'c', '2026-10-05T09:00:00Z'), issuerDid: null, issuerAccount: `0x${'1'.repeat(40)}` }

            await repository.save(document)

            expect(await repository.findByHash(hash('c'))).toMatchObject({ issuerDid: null, issuerAccount: `0x${'1'.repeat(40)}` })
        })

        it('GIVEN no document with that hash WHEN looking up THEN returns null', async () => {
            expect(await repository.findByHash(hash('c'))).toBeNull()
        })

        it('GIVEN a saved document WHEN saved again with a new state THEN keeps only the latest', async () => {
            const document = documentFixture('doc-1', 'a', '2026-10-05T09:00:00Z')
            await repository.save(document)

            const failed = { ...document, original: markFailed(markSubmitted(document.original, '0x1', SUBMITTED_AT), 'reverted') }
            await repository.save(failed)

            expect(await repository.findByHash(hash('a'))).toEqual(failed)
        })

        it('GIVEN documents in every state WHEN listing unfinished THEN returns unknown outcomes and owed stamps, oldest first', async () => {
            const draft = documentFixture('draft', 'a', '2026-10-05T10:00:00Z')
            const pending = documentFixture('pending', 'b', '2026-10-05T09:00:00Z')
            const hashOnly = documentFixture('hash-only', 'c', '2026-10-05T08:00:00Z')
            const failed = documentFixture('failed', 'd', '2026-10-05T07:00:00Z')
            const stampedPending = documentFixture('stamped-pending', 'e', '2026-10-05T11:00:00Z')
            const stampOwed = documentFixture('stamp-owed', '1', '2026-10-05T12:00:00Z')
            const noSpace = documentFixture('no-space', '2', '2026-10-05T06:00:00Z')
            const registered = (document: EvidenceDocument, tx: string) =>
                markIncluded(markSubmitted(document.original, tx, SUBMITTED_AT), INCLUSION)

            await repository.save(draft)
            await repository.save({ ...pending, original: markSubmitted(pending.original, '0x1', SUBMITTED_AT) })
            await repository.save(
                skipStamp({ ...hashOnly, original: registered(hashOnly, '0x2') }, STAMP_SKIP_REASON.HASH_ONLY_POLICY)
            )
            // A failed original owes no stamp yet: retrying it is the user's decision.
            await repository.save({ ...failed, original: markFailed(markSubmitted(failed.original, '0x3', SUBMITTED_AT), 'x') })
            await repository.save({
                ...stampedPending,
                stampStatus: STAMP_STATUS.STAMPED,
                original: registered(stampedPending, '0x4'),
                stamped: markSubmitted(draftRegistration(REGISTRATION_KIND.STAMPED, hash('9'), hash('e')), '0x5', SUBMITTED_AT),
            })
            await repository.save({ ...stampOwed, original: registered(stampOwed, '0x6') })
            await repository.save(
                skipStamp({ ...noSpace, original: registered(noSpace, '0x7') }, STAMP_SKIP_REASON.NO_FREE_SPACE)
            )

            const unfinished = await repository.findUnfinished()

            expect(unfinished.map((document) => document.id)).toEqual([
                'pending',
                'draft',
                'stamped-pending',
                'stamp-owed',
            ])
        })

        it('GIVEN several documents WHEN listing a page THEN returns them newest first with the total', async () => {
            for (const [index, digit] of ['a', 'b', 'c', 'd', 'e'].entries()) {
                await repository.save(documentFixture(`doc-${index}`, digit, `2026-10-05T0${index}:00:00Z`))
            }

            const first = await repository.list({ limit: 2, offset: 0 })
            const last = await repository.list({ limit: 2, offset: 4 })

            expect(first.total).toBe(5)
            expect(first.items.map((document) => document.id)).toEqual(['doc-4', 'doc-3'])
            expect(last.items.map((document) => document.id)).toEqual(['doc-0'])
            expect(await repository.list({ limit: 2, offset: 10 })).toEqual({ items: [], total: 5 })
        })

        it('GIVEN private and published files WHEN listing published THEN returns only documents with a published file, newest first', async () => {
            const included = (id: string, digit: string, createdAt: string) => {
                const base = documentFixture(id, digit, createdAt)
                return { ...base, original: markIncluded(markSubmitted(base.original, `0x${digit}`, SUBMITTED_AT), { ...INCLUSION, transactionHash: `0x${digit}` }) }
            }
            const privateDocument = included('doc-private', 'a', '2026-10-05T09:00:00Z')
            const older = included('doc-older', 'b', '2026-10-05T10:00:00Z')
            const newer = included('doc-newer', 'c', '2026-10-05T11:00:00Z')
            await repository.save(privateDocument)
            await repository.save({ ...older, original: { ...older.original, publishedAt: new Date('2026-10-06T08:00:00Z') } })
            await repository.save({ ...newer, original: { ...newer.original, publishedAt: new Date('2026-10-06T09:00:00Z') } })

            expect((await repository.findPublished()).map((document) => document.id)).toEqual(['doc-newer', 'doc-older'])

            await repository.save({ ...newer, original: { ...newer.original, publishedAt: null } })
            expect((await repository.findPublished()).map((document) => document.id)).toEqual(['doc-older'])
        })
    })
}
