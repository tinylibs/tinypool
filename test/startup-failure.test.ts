import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Tinypool } from 'tinypool'

const __dirname = dirname(fileURLToPath(import.meta.url))
const filename = resolve(__dirname, 'fixtures/startup-failure-or-eval.js')

const crash = `
  setImmediate(() => { throw new Error('crashed') })
  new Promise(() => {})
`

describe.each(['worker_threads', 'child_process'] as const)('%s', (runtime) => {
  // A thread passes its error on, a process only its exit
  const isThread = runtime === 'worker_threads'
  const startupError = isThread
    ? 'startup failed'
    : 'Worker exited unexpectedly'
  const crashError = isThread ? 'crashed' : 'Worker exited unexpectedly'

  test('rejects queued tasks when no worker can start', async () => {
    const env: Record<string, string> = { FAIL_ON_STARTUP: 'true' }
    const pool = createPool({ runtime, env, minThreads: 0 })

    const results = await Promise.allSettled([pool.run('1'), pool.run('2')])

    expect(results).toMatchObject([
      { status: 'rejected', reason: { message: startupError } },
      { status: 'rejected', reason: { message: startupError } },
    ])
    expect(pool.threads).toHaveLength(0)

    // The next task gets a new worker
    delete env.FAIL_ON_STARTUP
    await expect(pool.run('3')).resolves.toBe(3)
  })

  test('starts a worker for tasks queued behind a crashed one', async () => {
    const pool = createPool({ runtime, minThreads: 0 })

    const crashed = pool.run(crash)
    const queued = pool.run('1')

    await expect(crashed).rejects.toThrow(crashError)
    await expect(queued).resolves.toBe(1)
  })

  test('replaces a crashed worker after an earlier failed start', async () => {
    const env: Record<string, string> = { FAIL_ON_STARTUP: 'true' }
    const pool = createPool({ runtime, env, minThreads: 1 })

    // The initial worker and its replacement
    await vi.waitFor(() => expect(pool.threads).toHaveLength(0), 5_000)

    delete env.FAIL_ON_STARTUP
    await expect(pool.run('1')).resolves.toBe(1)
    await expect(pool.run(crash)).rejects.toThrow(crashError)

    expect(pool.threads).toHaveLength(1)
    await expect(pool.run('2')).resolves.toBe(2)
  })
})

function createPool(options: {
  runtime: 'worker_threads' | 'child_process'
  minThreads: number
  env?: Record<string, string>
}) {
  const pool = new Tinypool({ filename, maxThreads: 1, ...options })

  pool.on('error', () => {})
  onTestFinished(() => pool.destroy())

  return pool
}
