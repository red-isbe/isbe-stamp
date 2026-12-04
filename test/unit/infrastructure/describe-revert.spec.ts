import { describe, expect, it } from 'vitest'
import { Interface, makeError } from 'ethers'
import { describeRevert } from '../../../src/infrastructure/ledger/describe-revert.js'
import { EVIDENCE_REGISTRY_ABI } from '../../../src/infrastructure/ledger/evidence-registry-ledger.js'

const iface = new Interface(EVIDENCE_REGISTRY_ABI)
const did = `0x00${'cd'.repeat(19)}${'0'.repeat(24)}`
const signer = '0x7C416BE174D83e9197C359EE5846d3979F1de958'
const serviceDid = `0x${'ef'.repeat(32)}`

function callException(data: string) {
    const revert = iface.parseError(data)
    return makeError('execution reverted', 'CALL_EXCEPTION', {
        action: 'call',
        data,
        reason: null,
        transaction: { to: null, data: '0x' },
        invocation: null,
        revert: revert === null ? null : { name: revert.name, signature: revert.signature, args: [...revert.args] },
    })
}

describe('describeRevert', () => {
    it.each([
        ['EntityNotRegistered', [did], `EntityNotRegistered(${did})`],
        ['ServiceDidNotActive', [serviceDid], `ServiceDidNotActive(${serviceDid})`],
        ['SignerNotServiceKey', [serviceDid, signer], `SignerNotServiceKey(${serviceDid}, ${signer})`],
        ['OrganisationNotOperative', [did], `OrganisationNotOperative(${did})`],
        ['AccountHasNoRole', [signer, `0x${'3b'.repeat(32)}`], `AccountHasNoRole(${signer}, 0x${'3b'.repeat(32)})`],
        ['ParentNotRegistered', [`0x${'ab'.repeat(32)}`, did], `ParentNotRegistered(0x${'ab'.repeat(32)}, ${did})`],
        ['IsPaused', [], 'IsPaused()'],
    ])('GIVEN %s WHEN describing THEN shows its name and arguments', (name, args, expected) => {
        expect(describeRevert(callException(iface.encodeErrorResult(name, args)))).toBe(expected)
    })

    it('GIVEN a plain error WHEN describing THEN falls back to its message', () => {
        expect(describeRevert(new Error('connection refused'))).toBe('connection refused')
    })
})
