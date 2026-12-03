import { enabledModules } from '../modules'

describe('enabled modules', () => {
  test('events is registered so queue worker --all discovers events.worker', () => {
    expect(enabledModules).toEqual(
      expect.arrayContaining([{ id: 'events', from: '@open-mercato/events' }]),
    )
  })
})
