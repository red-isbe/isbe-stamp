import { describe, expect, it } from 'vitest'
import { toSha256Hex } from '../../../src/domain/hash.js'
import { GatedLedger, SetupIncompleteError } from '../../../src/infrastructure/ledger/gated-ledger.js'
import { FAKE_ISSUER_DID, FakeLedger, FixedClock } from '../../support/fakes.js'

const HASH = toSha256Hex(`0x${'ab'.repeat(32)}`)

describe('GatedLedger', () => {
    it('GIVEN the setup is not complete WHEN registering THEN fails without reaching any ledger', async () => {
        const gate = new GatedLedger()

        expect(gate.issuerDid).toBeNull()
        await expect(gate.submitRegistration(HASH, null)).rejects.toThrow(SetupIncompleteError)
        await expect(gate.findOwnRegistration(HASH)).rejects.toThrow(SetupIncompleteError)
    })

    it('GIVEN an opened and then closed gate WHEN registering THEN uses the ledger only while open', async () => {
        const gate = new GatedLedger()
        const ledger = new FakeLedger(new FixedClock(new Date('2026-10-29T14:00:00Z')))

        gate.open(ledger)
        await gate.submitRegistration(HASH, null)
        gate.close()

        expect(ledger.submissions).toHaveLength(1)
        expect(gate.isOpen).toBe(false)
        await expect(gate.submitRegistration(HASH, null)).rejects.toThrow(SetupIncompleteError)
    })

    it('GIVEN an open gate WHEN reading the issuer THEN is the connected entity', () => {
        const gate = new GatedLedger()
        gate.open(new FakeLedger(new FixedClock(new Date())))

        expect(gate.issuerDid).toBe(FAKE_ISSUER_DID)
    })
})
