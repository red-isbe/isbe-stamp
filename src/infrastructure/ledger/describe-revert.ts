import { isCallException } from 'ethers'

/** Custom error name and arguments when the ABI knows them, otherwise ethers' short message. */
export function describeRevert(error: unknown): string {
    if (isCallException(error) && error.revert !== null) {
        return `${error.revert.name}(${error.revert.args.map(String).join(', ')})`
    }
    if (error instanceof Error) {
        return 'shortMessage' in error && typeof error.shortMessage === 'string'
            ? error.shortMessage
            : error.message
    }
    return String(error)
}
