import type { Queue, QueuedJob, JobHandler, AsyncQueueOptions, ProcessResult } from '../types'
import { getRedisUrl, parseRedisUrl } from '@open-mercato/shared/lib/redis/connection'
import {
  EVENTS_QUEUE_NAME,
  buildQueueAddOptions,
  isLegacyEventsJob,
  recordEventsQueueShed,
  resolveEventsQueueMaxWaiting,
  shouldShedEventsJob,
  stampEventsJob,
} from './eventsQueuePolicy'

// BullMQ interface types - we define the shape we use to maintain type safety
// while keeping bullmq as an optional peer dependency
type ConnectionOptions = { host?: string; port?: number; password?: string; db?: number }

type BullRepeatOptions = { every?: number; pattern?: string }

interface BullJob<T> {
  data: T
  remove: () => Promise<void>
}

interface BullQueueInterface<T> {
  add: (
    name: string,
    data: T,
    opts?: { removeOnComplete?: boolean; removeOnFail?: number; attempts?: number; repeat?: BullRepeatOptions },
  ) => Promise<{ id?: string }>
  obliterate: (opts?: { force?: boolean }) => Promise<void>
  close: () => Promise<void>
  getJobCounts: (...states: string[]) => Promise<Record<string, number>>
  getJobs?: (types: string[], start?: number, end?: number, asc?: boolean) => Promise<Array<BullJob<T>>>
  getRepeatableJobs?: () => Promise<Array<{ key: string; name: string }>>
  removeRepeatableByKey?: (key: string) => Promise<boolean>
}

interface BullWorkerInterface {
  on: (event: string, handler: (...args: unknown[]) => void) => void
  close: () => Promise<void>
}

interface BullMQModule {
  Queue: new <T>(name: string, opts: { connection: ConnectionOptions }) => BullQueueInterface<T>
  Worker: new <T>(
    name: string,
    processor: (job: { id?: string; data: T; attemptsMade: number }) => Promise<void>,
    opts: { connection: ConnectionOptions; concurrency: number }
  ) => BullWorkerInterface
}

/**
 * Resolves Redis connection options from various sources.
 *
 * BullMQ requires connection options as `{ host, port, password, db }` object.
 * It does NOT accept raw URL strings in `{ connection: string }` format.
 */
function resolveConnection(options?: AsyncQueueOptions['connection']): ConnectionOptions {
  // Priority: explicit options > shared env helper
  if (options?.url) {
    return parseRedisUrl(options.url)
  }

  if (options?.host) {
    return {
      host: options.host,
      port: options.port ?? 6379,
      password: options.password,
    }
  }

  // Delegate env var resolution to the shared helper
  const url = getRedisUrl('QUEUE')
  return parseRedisUrl(url)
}

/**
 * Creates a BullMQ-based async queue.
 *
 * This strategy provides:
 * - Persistent job storage in Redis
 * - Automatic retries with exponential backoff
 * - Concurrent job processing
 * - Job prioritization and scheduling
 *
 * @template T - The payload type for jobs
 * @param name - Queue name
 * @param options - Async queue options
 */
export function createAsyncQueue<T = unknown>(
  name: string,
  options?: AsyncQueueOptions
): Queue<T> {
  const connection = resolveConnection(options?.connection)
  const concurrency = options?.concurrency ?? 1

  let bullQueue: BullQueueInterface<QueuedJob<T>> | null = null
  let bullWorker: BullWorkerInterface | null = null
  let bullmqModule: BullMQModule | null = null

  // -------------------------------------------------------------------------
  // Lazy BullMQ initialization
  // -------------------------------------------------------------------------

  async function getBullMQ(): Promise<BullMQModule> {
    if (!bullmqModule) {
      try {
        bullmqModule = await import('bullmq') as unknown as BullMQModule
      } catch {
        throw new Error(
          'BullMQ is required for async queue strategy. Install it with: npm install bullmq'
        )
      }
    }
    return bullmqModule
  }

  async function getQueue(): Promise<BullQueueInterface<QueuedJob<T>>> {
    if (!bullQueue) {
      const { Queue: BullQueueClass } = await getBullMQ()
      bullQueue = new BullQueueClass<QueuedJob<T>>(name, { connection })
    }
    return bullQueue
  }

  // -------------------------------------------------------------------------
  // Queue Implementation
  // -------------------------------------------------------------------------

  async function discardLegacyEventsJobs(queue: BullQueueInterface<QueuedJob<T>>): Promise<void> {
    if (name !== EVENTS_QUEUE_NAME || !queue.getJobs) return
    const pageSize = 200
    let start = 0
    for (let pass = 0; pass < 10000; pass += 1) {
      const batch = await queue.getJobs(
        ['waiting', 'delayed', 'paused'],
        start,
        start + pageSize - 1,
        true,
      )
      if (!batch || batch.length === 0) return
      let removed = 0
      for (const job of batch) {
        if (!isLegacyEventsJob(name, job.data)) continue
        await job.remove()
        removed += 1
      }
      if (removed === 0) {
        start += batch.length
        if (batch.length < pageSize) return
        continue
      }
    }
  }

  async function enqueue(data: T): Promise<string> {
    const queue = await getQueue()
    const jobData: QueuedJob<T> = {
      id: crypto.randomUUID(),
      payload: data,
      createdAt: new Date().toISOString(),
    }
    stampEventsJob(name, jobData)

    if (name === EVENTS_QUEUE_NAME) {
      // `process` in this closure is the queue method, not Node's global.
      const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
      const maxWaiting = resolveEventsQueueMaxWaiting(env?.EVENTS_QUEUE_MAX_WAITING)
      const counts = await queue.getJobCounts('waiting')
      const waiting = counts.waiting ?? 0
      if (shouldShedEventsJob(name, waiting, maxWaiting)) {
        recordEventsQueueShed()
        console.error(`[queue:${name}] refusing enqueue; waiting=${waiting} cap=${maxWaiting}`)
        return jobData.id
      }
    }

    const job = await queue.add(jobData.id, jobData, buildQueueAddOptions(name))

    return job.id ?? jobData.id
  }

  async function process(handler: JobHandler<T>): Promise<ProcessResult> {
    const { Worker } = await getBullMQ()
    const queue = await getQueue()
    await discardLegacyEventsJobs(queue)

    // Create worker that processes jobs
    bullWorker = new Worker<QueuedJob<T>>(
      name,
      async (job) => {
        const jobData = job.data
        await handler(jobData, {
          jobId: job.id ?? jobData.id,
          attemptNumber: job.attemptsMade + 1,
          queueName: name,
        })
      },
      {
        connection,
        concurrency,
      }
    )

    // Set up event handlers
    bullWorker.on('completed', (job) => {
      const jobWithId = job as { id?: string }
      console.log(`[queue:${name}] Job ${jobWithId.id} completed`)
    })

    bullWorker.on('failed', (job, err) => {
      const jobWithId = job as { id?: string } | undefined
      const error = err as Error
      console.error(`[queue:${name}] Job ${jobWithId?.id} failed:`, error.message)
    })

    bullWorker.on('error', (err) => {
      const error = err as Error
      console.error(`[queue:${name}] Worker error:`, error.message)
    })

    console.log(`[queue:${name}] Worker started with concurrency ${concurrency}`)

    // For async strategy, return a sentinel result indicating worker mode
    // processed=-1 signals that this is a continuous worker, not a batch process
    return { processed: -1, failed: -1, lastJobId: undefined }
  }

  async function schedule(
    jobName: string,
    options: { everyMs?: number; cron?: string },
  ): Promise<void> {
    if (!options.cron && !(options.everyMs && options.everyMs > 0)) {
      throw new Error('schedule() requires either a positive everyMs or a cron pattern')
    }
    const queue = await getQueue()

    // Remove any stale repeatable entry for this jobName so a changed
    // interval/pattern across deploys does not leave a second scheduler behind.
    try {
      const existing = (await queue.getRepeatableJobs?.()) ?? []
      for (const job of existing) {
        if (job.name === jobName && queue.removeRepeatableByKey) {
          await queue.removeRepeatableByKey(job.key)
        }
      }
    } catch {
      // BullMQ surface differences — best-effort cleanup, the add below still
      // converges to a single scheduler per (name + repeat key).
    }

    const repeat: BullRepeatOptions = options.cron
      ? { pattern: options.cron }
      : { every: options.everyMs }
    const jobData: QueuedJob<T> = {
      id: crypto.randomUUID(),
      payload: {} as T,
      createdAt: new Date().toISOString(),
    }
    await queue.add(jobName, jobData, {
      repeat,
      removeOnComplete: true,
      removeOnFail: 50,
    })
    console.log(`[queue:${name}] Scheduled repeatable "${jobName}" (${options.cron ?? `${options.everyMs}ms`})`)
  }

  async function clear(): Promise<{ removed: number }> {
    const queue = await getQueue()

    // Obliterate removes all jobs from the queue
    await queue.obliterate({ force: true })

    return { removed: -1 } // BullMQ obliterate doesn't return count
  }

  async function close(): Promise<void> {
    if (bullWorker) {
      await bullWorker.close()
      bullWorker = null
    }
    if (bullQueue) {
      await bullQueue.close()
      bullQueue = null
    }
  }

  async function getJobCounts(): Promise<{
    waiting: number
    active: number
    completed: number
    failed: number
  }> {
    const queue = await getQueue()
    const counts = await queue.getJobCounts('waiting', 'active', 'completed', 'failed')
    return {
      waiting: counts.waiting ?? 0,
      active: counts.active ?? 0,
      completed: counts.completed ?? 0,
      failed: counts.failed ?? 0,
    }
  }

  return {
    name,
    strategy: 'async',
    enqueue,
    process,
    clear,
    close,
    getJobCounts,
    schedule,
  }
}
