import { describe, expect, it } from 'vitest'
import { SerialQueue } from '../../../src/infrastructure/concurrency/serial-queue.js'

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('SerialQueue', () => {
    it('GIVEN concurrent tasks WHEN queued THEN they never overlap and run in arrival order', async () => {
        const queue = new SerialQueue()
        const events: string[] = []
        const task = (name: string, ms: number) => async () => {
            events.push(`start ${name}`)
            await delay(ms)
            events.push(`end ${name}`)
            return name
        }

        const results = await Promise.all([queue.run(task('a', 20)), queue.run(task('b', 1)), queue.run(task('c', 5))])

        expect(results).toEqual(['a', 'b', 'c'])
        expect(events).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c'])
    })

    it('GIVEN a failing task WHEN queued THEN its caller gets the error and the next task still runs', async () => {
        const queue = new SerialQueue()

        const failing = queue.run(async () => {
            throw new Error('boom')
        })
        const next = queue.run(async () => 'ok')

        await expect(failing).rejects.toThrow('boom')
        await expect(next).resolves.toBe('ok')
    })
})
