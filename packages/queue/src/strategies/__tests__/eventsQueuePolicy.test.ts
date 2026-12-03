import {
  DEFAULT_EVENTS_QUEUE_MAX_WAITING,
  EVENTS_QUEUE_JOB_VERSION,
  buildQueueAddOptions,
  isLegacyEventsJob,
  readEventsQueueShedCount,
  recordEventsQueueShed,
  resetEventsQueueShedCount,
  resolveEventsQueueMaxWaiting,
  shouldShedEventsJob,
  stampEventsJob,
} from '../eventsQueuePolicy'

describe('events queue policy', () => {
  afterEach(() => {
    resetEventsQueueShedCount()
  })

  test('other queues keep the historical add options', () => {
    expect(buildQueueAddOptions('gamification-event-process')).toEqual({
      removeOnComplete: true,
      removeOnFail: 1000,
    })
    expect(buildQueueAddOptions('gamification-event-process')).not.toHaveProperty('attempts')
  })

  test('events queue sets a single attempt and stamps a version', () => {
    expect(buildQueueAddOptions('events')).toEqual({
      removeOnComplete: true,
      removeOnFail: 1000,
      attempts: 1,
    })
    expect(stampEventsJob('events', { id: 'a' })).toEqual({
      id: 'a',
      eventsQueueVersion: EVENTS_QUEUE_JOB_VERSION,
    })
    expect(stampEventsJob('gamification-event-process', { id: 'a' })).toEqual({ id: 'a' })
  })

  test('sheds only the events queue once waiting reaches the cap', () => {
    expect(shouldShedEventsJob('events', 1000, 1000)).toBe(true)
    expect(shouldShedEventsJob('events', 999, 1000)).toBe(false)
    expect(shouldShedEventsJob('gamification-webhook-deliveries', 5000, 1000)).toBe(false)
  })

  test('legacy events jobs are the ones without the current version', () => {
    expect(isLegacyEventsJob('events', {})).toBe(true)
    expect(isLegacyEventsJob('events', { eventsQueueVersion: EVENTS_QUEUE_JOB_VERSION })).toBe(false)
    expect(isLegacyEventsJob('other', {})).toBe(false)
    expect(isLegacyEventsJob('events', null)).toBe(true)
  })

  test('max waiting falls back when the env value is missing or invalid', () => {
    expect(resolveEventsQueueMaxWaiting(undefined)).toBe(DEFAULT_EVENTS_QUEUE_MAX_WAITING)
    expect(resolveEventsQueueMaxWaiting('')).toBe(DEFAULT_EVENTS_QUEUE_MAX_WAITING)
    expect(resolveEventsQueueMaxWaiting('0')).toBe(DEFAULT_EVENTS_QUEUE_MAX_WAITING)
    expect(resolveEventsQueueMaxWaiting('nope')).toBe(DEFAULT_EVENTS_QUEUE_MAX_WAITING)
    expect(resolveEventsQueueMaxWaiting('250.9')).toBe(250)
  })

  test('shed counter increments only when recorded', () => {
    expect(readEventsQueueShedCount()).toBe(0)
    recordEventsQueueShed()
    recordEventsQueueShed()
    expect(readEventsQueueShedCount()).toBe(2)
  })
})
