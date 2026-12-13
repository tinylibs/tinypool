import { createHook } from 'node:async_hooks'
import { once } from 'node:events'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MessageChannel } from 'node:worker_threads'
import { Tinypool } from 'tinypool'

const __dirname = dirname(fileURLToPath(import.meta.url))
const evalFixture = resolve(__dirname, 'fixtures/eval.js')
const sleepFixture = resolve(__dirname, 'fixtures/sleep.js')

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe.each(['worker_threads', 'child_process'] as const)('%s', (runtime) => {
  test('destroy() while an isolated task is running does not respawn workers', async () => {
    const pool = new Tinypool({
      runtime,
      filename: sleepFixture,
      minThreads: 2,
      maxThreads: 2,
      isolateWorkers: true,
    })

    try {
      const running = pool.run({ time: 5000 })
      const runningRejection = expect(running).rejects.toThrow(
        /Terminating worker thread/
      )
      await delay(150)

      await pool.destroy()
      await runningRejection

      await delay(150)
      expect(pool.threads).toHaveLength(0)
    } finally {
      if (pool.threads.length > 0) {
        await pool.destroy()
      }
    }
  })

  test('task rejection with isolateWorkers finishes recycling before settling and does not respawn after destroy()', async () => {
    const pool = new Tinypool({
      runtime,
      filename: evalFixture,
      minThreads: 1,
      maxThreads: 1,
      isolateWorkers: true,
    })

    try {
      const initialThreadId = pool.threads[0]!.threadId

      await expect(
        pool.run('throw new Error("task failed")')
      ).rejects.toMatchObject({ message: 'task failed' })

      // Replacement worker should already be spawned and distinct before run() settles.
      expect(pool.threads).toHaveLength(1)
      expect(pool.threads[0]!.threadId).not.toBe(initialThreadId)

      await pool.destroy()
      await delay(150)
      expect(pool.threads).toHaveLength(0)
    } finally {
      if (pool.threads.length > 0) {
        await pool.destroy()
      }
    }
  })

  test('worker crash with isolateWorkers does not double-free workerId', async () => {
    const pool = new Tinypool({
      runtime,
      filename: evalFixture,
      minThreads: 1,
      maxThreads: 2,
      isolateWorkers: true,
    })

    try {
      await expect(
        pool.run(
          'setImmediate(() => { throw new Error("worker crash") }); new Promise(() => {})'
        )
      ).rejects.toBeTruthy()

      const ids = await Promise.all([
        pool.run(
          'new Promise((r) => setTimeout(() => r(process.__tinypool_state__.workerId), 150))'
        ),
        pool.run(
          'new Promise((r) => setTimeout(() => r(process.__tinypool_state__.workerId), 150))'
        ),
      ])

      expect(ids.sort((a, b) => a - b)).toStrictEqual([1, 2])
    } finally {
      await pool.destroy()
    }
  })

  test('aborting a running task with isolateWorkers does not double-free workerId', async () => {
    const pool = new Tinypool({
      runtime,
      filename: evalFixture,
      minThreads: 1,
      maxThreads: 2,
      isolateWorkers: true,
    })

    try {
      const originalWorker = pool.threads[0]!
      const workerExited = once(originalWorker as any, 'exit')
      const controller = new AbortController()
      const aborted = pool.run('new Promise(() => {})', {
        signal: controller.signal,
      })
      await delay(150)
      controller.abort()

      await expect(aborted).rejects.toThrow(/The task has been aborted/)
      await workerExited
      // Let terminate().then() microtasks complete before checking workerId allocation.
      await delay(50)

      const ids = await Promise.all([
        pool.run(
          'new Promise((r) => setTimeout(() => r(process.__tinypool_state__.workerId), 150))'
        ),
        pool.run(
          'new Promise((r) => setTimeout(() => r(process.__tinypool_state__.workerId), 150))'
        ),
      ])

      expect(ids.sort((a, b) => a - b)).toStrictEqual([1, 2])
    } finally {
      await pool.destroy()
    }
  })

  test('recycleWorkers() with concurrentTasksPerWorker waits for all in-flight tasks without aborting siblings', async () => {
    const pool = new Tinypool({
      runtime,
      filename: evalFixture,
      minThreads: 1,
      maxThreads: 1,
      concurrentTasksPerWorker: 2,
    })

    try {
      const initialThreadId = pool.threads[0]!.threadId
      const fastTask = pool.run(
        'new Promise((r) => setTimeout(() => r("fast"), 100))'
      )
      const slowTask = pool.run(
        'new Promise((r) => setTimeout(() => r("slow"), 300))'
      )

      await delay(30)
      await pool.recycleWorkers()

      // New task queued after recycleWorkers() must wait for a fresh worker
      // rather than being dispatched onto the retiring worker.
      const nextTask = pool.run(
        runtime === 'child_process'
          ? 'process.pid'
          : '(async () => (await import("node:worker_threads")).threadId)()'
      )
      // Attach rejection handler in case a failure triggers finally -> destroy()
      nextTask.catch(() => {})

      expect(await fastTask).toBe('fast')
      expect(await slowTask).toBe('slow')
      expect(await nextTask).not.toBe(initialThreadId)
      expect(pool.threads[0]!.threadId).not.toBe(initialThreadId)
    } finally {
      await pool.destroy()
    }
  })

  test('worker crash with minThreads: 0 spawns a replacement worker for queued tasks', async () => {
    const pool = new Tinypool({
      runtime,
      filename: evalFixture,
      minThreads: 0,
      maxThreads: 1,
    })

    try {
      const crashing = pool.run(
        'setTimeout(() => { throw new Error("boom") }, 50); new Promise(() => {})'
      )
      const queued = pool.run('42')

      await expect(crashing).rejects.toBeTruthy()
      expect(await queued).toBe(42)
    } finally {
      await pool.destroy()
    }
  })

  test('aborting a running task with minThreads: 0 spawns a replacement worker for queued tasks', async () => {
    const pool = new Tinypool({
      runtime,
      filename: evalFixture,
      minThreads: 0,
      maxThreads: 1,
      isolateWorkers: true,
    })

    try {
      const controller = new AbortController()
      const drained = once(pool, 'drain')
      const aborted = pool.run('new Promise(() => {})', {
        signal: controller.signal,
      })
      await drained

      const queued = pool.run('42')
      controller.abort()

      await expect(aborted).rejects.toThrow(/The task has been aborted/)
      expect(await queued).toBe(42)
    } finally {
      await pool.destroy()
    }
  })

  test('aborting a running task during destroy() does not respawn zombie workers', async () => {
    const pool = new Tinypool({
      runtime,
      filename: evalFixture,
      minThreads: 1,
      maxThreads: 1,
    })

    try {
      const controller = new AbortController()
      const running = pool.run('new Promise(() => {})', {
        signal: controller.signal,
      })
      const runningRejection = expect(running).rejects.toThrow(
        /The task has been aborted|Terminating worker thread/
      )
      await delay(150)

      const destroyPromise = pool.destroy()
      controller.abort()

      await Promise.all([destroyPromise, runningRejection])
      await delay(150)
      expect(pool.threads).toHaveLength(0)
    } finally {
      if (pool.threads.length > 0) {
        await pool.destroy()
      }
    }
  })

  test('aborting a CPU-bound task with teardown skips teardown so destroy() does not hang', async () => {
    const filename = new URL(
      'data:text/javascript,' +
        encodeURIComponent(`
          export default function run() {
            while (true) {}
          }
          export function teardown() {
            return 'should-not-run-on-aborted-worker'
          }
        `)
    )

    const pool = new Tinypool({
      runtime,
      filename,
      minThreads: 1,
      maxThreads: 1,
      teardown: 'teardown',
    })

    try {
      const controller = new AbortController()
      const running = pool.run({}, { signal: controller.signal })
      await delay(150)
      controller.abort()

      await expect(running).rejects.toThrow(/The task has been aborted/)
      await pool.destroy()
      expect(pool.threads).toHaveLength(0)
    } finally {
      if (pool.threads.length > 0) {
        await pool.destroy()
      }
    }
  })

  test('worker crash with teardown skips teardown on dead worker so destroy() does not hang', async () => {
    const filename = new URL(
      'data:text/javascript,' +
        encodeURIComponent(`
          export default function run() {
            setImmediate(() => { throw new Error('fatal crash') })
            return new Promise(() => {})
          }
          export function teardown() {
            return 'should-not-run-on-dead-worker'
          }
        `)
    )

    const pool = new Tinypool({
      runtime,
      filename,
      minThreads: 1,
      maxThreads: 1,
      teardown: 'teardown',
    })

    try {
      await expect(pool.run({})).rejects.toThrow(
        runtime === 'child_process'
          ? /Worker exited unexpectedly/
          : /fatal crash/
      )
      await pool.destroy()
      expect(pool.threads).toHaveLength(0)
    } finally {
      if (pool.threads.length > 0) {
        await pool.destroy()
      }
    }
  })

  test('destroy() followed by abort() on a CPU-bound task with teardown completes promptly', async () => {
    const filename = new URL(
      'data:text/javascript,' +
        encodeURIComponent(`
          export default function run() {
            while (true) {}
          }
          export function teardown() {
            return 'should-not-hang'
          }
        `)
    )

    const pool = new Tinypool({
      runtime,
      filename,
      minThreads: 1,
      maxThreads: 1,
      isolateWorkers: true,
      teardown: 'teardown',
    })

    try {
      const controller = new AbortController()
      const drained = once(pool, 'drain')
      const running = pool.run({}, { signal: controller.signal })
      const runningRejection = expect(running).rejects.toThrow(
        /The task has been aborted|Terminating worker thread/
      )
      await drained
      await delay(100)

      const destroyPromise = pool.destroy()
      controller.abort()

      await Promise.all([destroyPromise, runningRejection])
      await delay(150)
      expect(pool.threads).toHaveLength(0)
    } finally {
      if (pool.threads.length > 0) {
        await pool.destroy()
      }
    }
  })

  test('recycling a worker with minThreads: 0 spawns a replacement for tasks parked in skipQueue', async () => {
    const pool = new Tinypool({
      runtime,
      filename: evalFixture,
      minThreads: 0,
      maxThreads: 1,
      concurrentTasksPerWorker: 2,
    })

    try {
      const drained = once(pool, 'drain')
      const fast = pool.run(
        'new Promise((r) => setTimeout(() => r("fast"), 80))'
      )
      await drained

      const slow = pool.run(
        'new Promise((r) => setTimeout(() => r("slow"), 300))'
      )
      const controller = new AbortController()
      const skipped = pool.run('42', { signal: controller.signal })

      expect(await fast).toBe('fast')
      // After fast finishes while slow is still running, the abortable task has
      // been shifted off taskQueue and parked in skipQueue.
      const recyclePromise = pool.recycleWorkers()

      expect(await slow).toBe('slow')
      await recyclePromise
      expect(await skipped).toBe(42)
    } finally {
      await pool.destroy()
    }
  })

  test('destroy() followed concurrently by recycleWorkers() does not respawn zombie workers', async () => {
    const pool = new Tinypool({
      runtime,
      filename: sleepFixture,
      minThreads: 1,
      maxThreads: 1,
    })

    try {
      await Promise.all([pool.destroy(), pool.recycleWorkers()])
      await delay(150)
      expect(pool.threads).toHaveLength(0)
    } finally {
      if (pool.threads.length > 0) {
        await pool.destroy()
      }
    }
  })

  test('concurrent destroy() calls settle identically and emit async resource destroy once', async () => {
    const filename = new URL(
      'data:text/javascript,' +
        encodeURIComponent(`
          export default function run() {
            return 'ok'
          }
          export function teardown() {
            throw new Error('teardown boom')
          }
        `)
    )

    let poolAsyncId: number | undefined
    let destroyCount = 0
    let onCleanup = () => {}
    const waitForCleanup = new Promise<void>((r) => (onCleanup = r))

    const hook = createHook({
      init(asyncId, type) {
        if (type === 'Tinypool' && poolAsyncId === undefined) {
          poolAsyncId = asyncId
        }
      },
      destroy(asyncId) {
        if (asyncId === poolAsyncId) {
          destroyCount++
          onCleanup()
        }
      },
    })
    hook.enable()

    try {
      const pool = new Tinypool({
        runtime,
        filename,
        minThreads: 3,
        maxThreads: 3,
        teardown: 'teardown',
      })

      await Promise.all([pool.run({}), pool.run({}), pool.run({})])

      const [r1, r2] = await Promise.allSettled([
        pool.destroy(),
        pool.destroy(),
      ])

      expect(r1.status).toBe('rejected')
      expect(r2.status).toBe('rejected')
      if (r1.status === 'rejected') {
        expect(r1.reason).toMatchObject({ message: 'teardown boom' })
      }
      if (r2.status === 'rejected') {
        expect(r2.reason).toMatchObject({ message: 'teardown boom' })
      }

      await waitForCleanup
      await delay(50)
      expect(destroyCount).toBe(1)
      expect(pool.threads).toHaveLength(0)
    } finally {
      hook.disable()
    }
  })

  test.each([false, true])(
    'tasks submitted while destroy() is in flight resume after destroy settles (throwingTeardown=%s)',
    async (throwingTeardown) => {
      const filename = new URL(
        'data:text/javascript,' +
          encodeURIComponent(`
            let ranTask = false
            export default function run(value) {
              ranTask = true
              return value
            }
            export async function teardown() {
              if (!ranTask) {
                await new Promise((r) => setTimeout(r, 400))
                if (${throwingTeardown}) {
                  throw new Error('idle teardown boom')
                }
              }
            }
          `)
      )

      const pool = new Tinypool({
        runtime,
        filename,
        minThreads: 1,
        maxThreads: 1,
        isolateWorkers: true,
        teardown: 'teardown',
      })

      try {
        const d = pool.destroy()
        const a = pool.run(1)
        const b = pool.run(2)

        expect(await a).toBe(1)
        if (throwingTeardown) {
          await expect(d).rejects.toMatchObject({
            message: 'idle teardown boom',
          })
        } else {
          await d
        }
        expect(await b).toBe(2)
      } finally {
        await pool.destroy().catch(() => {})
      }
    }
  )
})

test('task rejection with isolateWorkers awaits teardown before rejecting', async () => {
  const filename = new URL(
    'data:text/javascript,' +
      encodeURIComponent(`
        let port
        export default function run(opts) {
          port = opts.port
          throw new Error('handler boom')
        }
        export async function teardown() {
          await new Promise((r) => setTimeout(r, 80))
          port?.postMessage('teardown-complete')
        }
      `)
  )

  const pool = new Tinypool({
    filename,
    minThreads: 1,
    maxThreads: 1,
    isolateWorkers: true,
    teardown: 'teardown',
  })

  const { port1, port2 } = new MessageChannel()
  const events: string[] = []
  port2.on('message', (msg: string) => events.push(msg))

  try {
    await expect(
      pool.run({ port: port1 }, { transferList: [port1] })
    ).rejects.toThrow('handler boom')

    // Teardown must have finished before pool.run() rejected.
    expect(events).toStrictEqual(['teardown-complete'])
  } finally {
    port1.close()
    port2.close()
    await pool.destroy()
  }
})

test('destroy() called during in-flight recycleWorkers() does not respawn workers', async () => {
  const pool = new Tinypool({
    filename: sleepFixture,
    minThreads: 2,
    maxThreads: 2,
  })

  try {
    const recyclePromise = pool.recycleWorkers()
    const destroyPromise = pool.destroy()

    await Promise.all([recyclePromise, destroyPromise])
    await delay(150)

    expect(pool.threads).toHaveLength(0)
  } finally {
    if (pool.threads.length > 0) {
      await pool.destroy()
    }
  }
})

test('maxMemoryLimitBeforeRecycle with concurrentTasksPerWorker waits for sibling task', async () => {
  const pool = new Tinypool({
    filename: evalFixture,
    minThreads: 1,
    maxThreads: 1,
    concurrentTasksPerWorker: 2,
    maxMemoryLimitBeforeRecycle: 1,
  })

  try {
    const initialThreadId = pool.threads[0]!.threadId
    const fast = pool.run('new Promise((r) => setTimeout(() => r("fast"), 50))')
    const slow = pool.run(
      'new Promise((r) => setTimeout(() => r("slow"), 250))'
    )

    expect(await fast).toBe('fast')
    expect(await slow).toBe('slow')
    expect(pool.threads).toHaveLength(1)
    expect(pool.threads[0]!.threadId).not.toBe(initialThreadId)
  } finally {
    await pool.destroy()
  }
})

test('teardown error still terminates worker cleanly without hanging destroy()', async () => {
  const filename = new URL(
    'data:text/javascript,' +
      encodeURIComponent(`
        export default function run() {
          return 'ok'
        }
        export function teardown() {
          throw new Error('teardown boom')
        }
      `)
  )

  const pool = new Tinypool({
    filename,
    minThreads: 1,
    maxThreads: 1,
    teardown: 'teardown',
  })

  expect(await pool.run({})).toBe('ok')
  await expect(pool.destroy()).rejects.toThrow('teardown boom')
  expect(pool.threads).toHaveLength(0)
})

test('teardown error during isolated recycle still replaces worker for queued tasks', async () => {
  const filename = new URL(
    'data:text/javascript,' +
      encodeURIComponent(`
        let failTeardown = false
        export default function run(shouldFailTeardown) {
          failTeardown = shouldFailTeardown
          return shouldFailTeardown ? 'first' : 'second'
        }
        export function teardown() {
          if (failTeardown) {
            throw new Error('teardown boom')
          }
        }
      `)
  )

  const pool = new Tinypool({
    filename,
    minThreads: 1,
    maxThreads: 1,
    isolateWorkers: true,
    teardown: 'teardown',
  })

  try {
    const first = pool.run(true)
    const second = pool.run(false)

    await expect(first).rejects.toThrow('teardown boom')
    expect(await second).toBe('second')
  } finally {
    await pool.destroy()
  }
})

test('destroy() called while isolated task teardown is running waits for cleanup and does not respawn', async () => {
  const filename = new URL(
    'data:text/javascript,' +
      encodeURIComponent(`
        let port
        export default function run(opts) {
          port = opts.port
          return 'ok'
        }
        export async function teardown() {
          port?.postMessage('teardown-started')
          await new Promise((r) => setTimeout(r, 150))
          port?.postMessage('teardown-finished')
        }
      `)
  )

  const pool = new Tinypool({
    filename,
    minThreads: 1,
    maxThreads: 1,
    isolateWorkers: true,
    teardown: 'teardown',
  })

  const { port1, port2 } = new MessageChannel()
  const events: string[] = []
  let resolveTeardownStarted: () => void
  const teardownStarted = new Promise<void>((r) => {
    resolveTeardownStarted = r
  })
  port2.on('message', (msg: string) => {
    events.push(msg)
    if (msg === 'teardown-started') {
      resolveTeardownStarted()
    }
  })

  try {
    const taskPromise = pool.run({ port: port1 }, { transferList: [port1] })
    await teardownStarted

    // Worker is already removed from pool.workers and mid-teardown; destroy()
    // must await the in-flight removal and prevent respawning workers after it.
    await pool.destroy()
    expect(events).toStrictEqual(['teardown-started', 'teardown-finished'])
    expect(await taskPromise).toBe('ok')

    await delay(150)
    expect(pool.threads).toHaveLength(0)
  } finally {
    port1.close()
    port2.close()
    if (pool.threads.length > 0) {
      await pool.destroy()
    }
  }
})

test('uncaught exception inside teardown during destroy() rejects cleanly without respawning', async () => {
  const filename = new URL(
    'data:text/javascript,' +
      encodeURIComponent(`
        export default function run() {
          return 'ok'
        }
        export function teardown() {
          setImmediate(() => { throw new Error('teardown crash') })
          return new Promise(() => {})
        }
      `)
  )

  const pool = new Tinypool({
    filename,
    minThreads: 1,
    maxThreads: 1,
    teardown: 'teardown',
  })

  try {
    expect(await pool.run({})).toBe('ok')
    await expect(pool.destroy()).rejects.toThrow('teardown crash')
    await delay(150)
    expect(pool.threads).toHaveLength(0)
  } finally {
    if (pool.threads.length > 0) {
      await pool.destroy()
    }
  }
})

test('teardown error during recycleWorkers() still restores minThreads and rejects with teardown error', async () => {
  const filename = new URL(
    'data:text/javascript,' +
      encodeURIComponent(`
        let shouldFail = false
        export default function run(v) {
          shouldFail = v
          return 'ok'
        }
        export function teardown() {
          if (shouldFail) {
            throw new Error('recycle teardown boom')
          }
        }
      `)
  )

  const pool = new Tinypool({
    filename,
    minThreads: 1,
    maxThreads: 1,
    teardown: 'teardown',
  })

  try {
    expect(await pool.run(true)).toBe('ok')
    await expect(pool.recycleWorkers()).rejects.toThrow('recycle teardown boom')
    expect(pool.threads).toHaveLength(1)
    expect(await pool.run(false)).toBe('ok')
  } finally {
    await pool.destroy()
  }
})

test('task error takes precedence when both task and teardown throw during isolated recycle', async () => {
  const filename = new URL(
    'data:text/javascript,' +
      encodeURIComponent(`
        let failAll = false
        export default function run(shouldFail) {
          failAll = shouldFail
          if (shouldFail) {
            throw new Error('task error')
          }
          return 'recovered'
        }
        export function teardown() {
          if (failAll) {
            throw new Error('teardown error')
          }
        }
      `)
  )

  const pool = new Tinypool({
    filename,
    minThreads: 1,
    maxThreads: 1,
    isolateWorkers: true,
    teardown: 'teardown',
  })

  try {
    const initialThreadId = pool.threads[0]!.threadId

    await expect(pool.run(true)).rejects.toThrow('task error')
    expect(pool.threads).toHaveLength(1)
    expect(pool.threads[0]!.threadId).not.toBe(initialThreadId)
    expect(await pool.run(false)).toBe('recovered')
  } finally {
    await pool.destroy()
  }
})

test('destroy() still emits async resource destroy when teardown throws', async () => {
  const filename = new URL(
    'data:text/javascript,' +
      encodeURIComponent(`
        export default function run() {
          return 'ok'
        }
        export function teardown() {
          throw new Error('teardown boom')
        }
      `)
  )

  let onCleanup = () => {}
  const waitForCleanup = new Promise<void>((r) => (onCleanup = r))
  const ids = new Set<number>()

  const hook = createHook({
    init(asyncId, type) {
      if (type === 'Tinypool') {
        ids.add(asyncId)
      }
    },
    destroy(asyncId) {
      if (ids.has(asyncId)) {
        ids.delete(asyncId)
        onCleanup()
      }
    },
  })
  hook.enable()

  try {
    const pool = new Tinypool({
      filename,
      minThreads: 1,
      maxThreads: 1,
      teardown: 'teardown',
    })

    expect(await pool.run({})).toBe('ok')
    expect(ids.size).toBe(1)

    await expect(pool.destroy()).rejects.toThrow('teardown boom')
    await waitForCleanup
    expect(ids.size).toBe(0)
  } finally {
    hook.disable()
  }
})
