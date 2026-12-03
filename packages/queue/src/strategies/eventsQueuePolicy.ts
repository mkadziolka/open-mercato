/**
 * Limits that apply only to BullMQ queue `events`.
 *
 * Other queues keep today's enqueue defaults: no explicit `attempts`, no wait
 * ceiling, and no job version stamp. The `events` queue is the Open Mercato
 * persistent bus. A missing consumer used to leave jobs in `wait` forever.
 */

export const EVENTS_QUEUE_NAME = 'events'
export const EVENTS_QUEUE_JOB_VERSION = 1
export const DEFAULT_EVENTS_QUEUE_MAX_WAITING = 1000

export type QueueAddOptions = {
  removeOnComplete: true
  removeOnFail: number
  attempts?: number
}

export type EventsJobStamp = {
  eventsQueueVersion?: number
}

let eventsQueueShedCount = 0

export function resolveEventsQueueMaxWaiting(raw: string | undefined): number {
  if (raw == null || raw.trim() === '') return DEFAULT_EVENTS_QUEUE_MAX_WAITING
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_EVENTS_QUEUE_MAX_WAITING
  return Math.floor(parsed)
}

export function buildQueueAddOptions(queueName: string): QueueAddOptions {
  const base: QueueAddOptions = {
    removeOnComplete: true,
    removeOnFail: 1000,
  }
  if (queueName !== EVENTS_QUEUE_NAME) return base
  return { ...base, attempts: 1 }
}

export function shouldShedEventsJob(queueName: string, waiting: number, maxWaiting: number): boolean {
  return queueName === EVENTS_QUEUE_NAME && waiting >= maxWaiting
}

export function stampEventsJob<T extends EventsJobStamp>(queueName: string, job: T): T {
  if (queueName !== EVENTS_QUEUE_NAME) return job
  job.eventsQueueVersion = EVENTS_QUEUE_JOB_VERSION
  return job
}

export function isLegacyEventsJob(queueName: string, job: EventsJobStamp | null | undefined): boolean {
  if (queueName !== EVENTS_QUEUE_NAME) return false
  return job?.eventsQueueVersion !== EVENTS_QUEUE_JOB_VERSION
}

export function recordEventsQueueShed(): void {
  eventsQueueShedCount += 1
}

export function readEventsQueueShedCount(): number {
  return eventsQueueShedCount
}

export function resetEventsQueueShedCount(): void {
  eventsQueueShedCount = 0
}
