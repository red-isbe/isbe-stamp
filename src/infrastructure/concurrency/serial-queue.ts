/**
 * Runs tasks one at a time, in arrival order. Uploads and the retry job share one
 * signing key, so their submissions must never interleave (sequential nonce).
 */
export class SerialQueue {
    private tail: Promise<unknown> = Promise.resolve()

    run<T>(task: () => Promise<T>): Promise<T> {
        const result = this.tail.then(task)
        // A failed task must not block the ones queued after it.
        this.tail = result.catch(() => undefined)
        return result
    }
}
