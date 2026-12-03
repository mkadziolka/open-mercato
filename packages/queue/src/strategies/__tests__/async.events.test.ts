type RecordedQueue = {
  name: string
  add: jest.Mock
  getJobCounts: jest.Mock
}

type MockState = {
  waiting: number
  jobs: Array<{ data: Record<string, unknown>; remove: jest.Mock }>
  queues: RecordedQueue[]
}

jest.mock('bullmq', () => {
  const state: MockState = { waiting: 0, jobs: [], queues: [] }
  return {
    __state: state,
    Queue: jest.fn().mockImplementation((name: string) => {
      const queue: RecordedQueue = {
        name,
        add: jest.fn().mockResolvedValue({ id: 'bull-1' }),
        getJobCounts: jest.fn(async () => ({ waiting: state.waiting })),
      }
      state.queues.push(queue)
      return {
        ...queue,
        getJobs: jest.fn(async () => state.jobs.splice(0, state.jobs.length)),
        close: jest.fn(),
        obliterate: jest.fn(),
      }
    }),
    Worker: jest.fn().mockImplementation(() => ({
      on: jest.fn(),
      close: jest.fn(),
    })),
  }
})

import * as bullmq from 'bullmq'
import { createAsyncQueue } from '../async'
import { EVENTS_QUEUE_JOB_VERSION, readEventsQueueShedCount, resetEventsQueueShedCount } from '../eventsQueuePolicy'

const state = (bullmq as unknown as { __state: MockState }).__state
const connection = { host: '127.0.0.1', port: 6379 }

describe('async events queue', () => {
  const nodeProcess = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
  const previousCap = nodeProcess?.env?.EVENTS_QUEUE_MAX_WAITING

  beforeEach(() => {
    state.waiting = 0
    state.jobs = []
    state.queues = []
    resetEventsQueueShedCount()
    if (nodeProcess?.env) delete nodeProcess.env.EVENTS_QUEUE_MAX_WAITING
  })

  afterAll(() => {
    if (!nodeProcess?.env) return
    if (previousCap == null) delete nodeProcess.env.EVENTS_QUEUE_MAX_WAITING
    else nodeProcess.env.EVENTS_QUEUE_MAX_WAITING = previousCap
  })

  test('events enqueue sets attempts and a version, and other queues do not', async () => {
    const events = createAsyncQueue<{ n: number }>('events', { connection })
    const other = createAsyncQueue<{ n: number }>('gamification-event-process', { connection })

    await events.enqueue({ n: 1 })
    await other.enqueue({ n: 2 })

    const eventsQueue = state.queues.find((queue) => queue.name === 'events')!
    const otherQueue = state.queues.find((queue) => queue.name === 'gamification-event-process')!
    expect(eventsQueue.getJobCounts).toHaveBeenCalledWith('waiting')
    expect(otherQueue.getJobCounts).not.toHaveBeenCalled()

    const eventsAdd = eventsQueue.add.mock.calls[0]
    expect(eventsAdd[2]).toEqual({ removeOnComplete: true, removeOnFail: 1000, attempts: 1 })
    expect(eventsAdd[1].eventsQueueVersion).toBe(EVENTS_QUEUE_JOB_VERSION)
    expect(eventsAdd[1].payload).toEqual({ n: 1 })

    const otherAdd = otherQueue.add.mock.calls[0]
    expect(otherAdd[2]).toEqual({ removeOnComplete: true, removeOnFail: 1000 })
    expect(otherAdd[1].eventsQueueVersion).toBeUndefined()
  })

  test('events enqueue is refused at the wait cap and does not call add', async () => {
    if (nodeProcess?.env) nodeProcess.env.EVENTS_QUEUE_MAX_WAITING = '2'
    const events = createAsyncQueue('events', { connection })
    await events.enqueue({ ok: true })
    const eventsQueue = state.queues.find((queue) => queue.name === 'events')!
    state.waiting = 2

    const id = await events.enqueue({ ok: false })

    expect(id).toEqual(expect.any(String))
    expect(eventsQueue.add).toHaveBeenCalledTimes(1)
    expect(readEventsQueueShedCount()).toBe(1)
  })

  test('starting the events worker deletes unversioned jobs and keeps versioned ones', async () => {
    const legacy = {
      data: { id: 'old', payload: { event: 'gamification.points.updated' }, createdAt: '2026-04-01' },
      remove: jest.fn(),
    }
    const current = {
      data: {
        id: 'new',
        payload: { event: 'auth.user.updated' },
        createdAt: '2026-12-03',
        eventsQueueVersion: EVENTS_QUEUE_JOB_VERSION,
      },
      remove: jest.fn(),
    }
    state.jobs = [legacy, current]
    const events = createAsyncQueue('events', { connection })

    await events.process(async () => {})

    expect(legacy.remove).toHaveBeenCalledTimes(1)
    expect(current.remove).not.toHaveBeenCalled()
  })
})
