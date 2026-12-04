import { describe, expect, it } from 'vitest'
import { InvalidTransitionError } from '../../../src/domain/errors.js'
import {
    REGISTRATION_KIND,
    REGISTRATION_STATUS,
    draftRegistration,
    markFailed,
    markIncluded,
    markSubmitted,
    nextSubmissionDue,
    type BlockInclusion,
} from '../../../src/domain/evidence.js'
import { toSha256Hex } from '../../../src/domain/hash.js'

const HASH = toSha256Hex(`0x${'a'.repeat(64)}`)
const SUBMITTED_AT = new Date('2026-10-05T09:59:00Z')
const INCLUSION: BlockInclusion = {
    transactionHash: '0xabc',
    blockNumber: 1n,
    registeredAt: new Date('2026-10-05T10:00:00Z'),
    signer: `0x${'a'.repeat(40)}`,
}

describe('Registration lifecycle', () => {
    it('GIVEN a draft WHEN submitted and included THEN ends registered with block data', () => {
        const registered = markIncluded(
            markSubmitted(draftRegistration(REGISTRATION_KIND.ORIGINAL, HASH), '0xabc', SUBMITTED_AT),
            INCLUSION
        )

        expect(registered.status).toBe(REGISTRATION_STATUS.REGISTERED)
        expect(registered.attempts).toBe(1)
        expect(registered.inclusion).toEqual(INCLUSION)
    })

    it('GIVEN a registered registration WHEN marked failed THEN throws', () => {
        const registered = markIncluded(
            markSubmitted(draftRegistration(REGISTRATION_KIND.ORIGINAL, HASH), '0xabc', SUBMITTED_AT),
            INCLUSION
        )

        expect(() => markFailed(registered, 'late revert')).toThrow(
            InvalidTransitionError
        )
    })

    it('GIVEN a failed registration WHEN resubmitted THEN goes back to pending and counts the attempt', () => {
        const failed = markFailed(
            markSubmitted(draftRegistration(REGISTRATION_KIND.ORIGINAL, HASH), '0x1', SUBMITTED_AT),
            'reverted'
        )

        const retried = markSubmitted(failed, '0x2', SUBMITTED_AT)

        expect(retried.status).toBe(REGISTRATION_STATUS.PENDING)
        expect(retried.attempts).toBe(2)
        expect(retried.lastError).toBeNull()
        expect(retried.lastSubmittedAt).toEqual(SUBMITTED_AT)
    })
})

describe('Retry backoff', () => {
    const BASE = 60_000
    const MAX = 10 * 60_000
    const submittedTimes = (attempts: number) => {
        let registration = draftRegistration(REGISTRATION_KIND.ORIGINAL, HASH)
        for (let attempt = 0; attempt < attempts; attempt++) {
            registration = markSubmitted(registration, `0x${attempt}`, SUBMITTED_AT)
        }
        return registration
    }

    it('GIVEN a registration never sent WHEN asking when to resend THEN it has no backoff', () => {
        expect(nextSubmissionDue(draftRegistration(REGISTRATION_KIND.ORIGINAL, HASH), BASE, MAX)).toBeNull()
    })

    it.each([
        [1, BASE],
        [2, 2 * BASE],
        [3, 4 * BASE],
        [4, 8 * BASE],
        [5, MAX],
        [12, MAX],
    ])('GIVEN %i submissions WHEN asking when to resend THEN waits %i ms from the last one', (attempts, wait) => {
        expect(nextSubmissionDue(submittedTimes(attempts), BASE, MAX)).toEqual(new Date(SUBMITTED_AT.getTime() + wait))
    })
})
