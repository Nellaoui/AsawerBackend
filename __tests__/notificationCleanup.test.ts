export {};

jest.mock('../models/Notification', () => ({ find: jest.fn(), deleteMany: jest.fn() }));
jest.mock('../models/WorkflowCase', () => ({ find: jest.fn() }));
jest.mock('../models/User', () => ({ findOne: jest.fn() }));
jest.mock('../utils/pushNotification', () => ({ sendPushToUser: jest.fn(async () => {}) }));

const Notification = require('../models/Notification');
const WorkflowCase = require('../models/WorkflowCase');
const User = require('../models/User');
const { oldestIdToKeep, removeOldNotifications } = require('../utils/notificationCleanup');
const { checkWorkflowDeadlines } = require('../utils/workflowNotifications');

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-12-23T22:00:00Z');

describe('old notifications', () => {
  // Newest ids are larger, as in MongoDB.
  const idAt = (time: number, n: number) => Math.floor(time / 1000).toString(16).padStart(8, '0') + n.toString(16).padStart(16, '0');
  let ids: string[];

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    Notification.find.mockImplementation((filter: any) => {
      let size = 0;
      const query: any = {
        sort: () => query,
        limit: (n: number) => { size = n; return query; },
        select: () => query,
        lean: async () => ids.filter(id => id < String(filter._id.$lt)).sort().slice(0, size).map(_id => ({ _id }))
      };
      return query;
    });
    Notification.deleteMany.mockImplementation(async ({ _id }: any) => {
      const before = ids.length;
      ids = ids.filter(id => id < _id.$gte || id > _id.$lte);
      return { deletedCount: before - ids.length };
    });
  });

  test('are removed in batches and everything from the last 30 days stays', async () => {
    const old = Array.from({ length: 4500 }, (_, i) => idAt(now.getTime() - 31 * DAY, i));
    const kept = [idAt(now.getTime() - 29 * DAY, 1), idAt(now.getTime(), 2)];
    ids = [...old, ...kept];
    expect(await removeOldNotifications({ now, pauseMs: 0 })).toBe(4500);
    expect(ids).toEqual(kept);
    expect(Notification.deleteMany).toHaveBeenCalledTimes(3);
  });

  test('the limit is exactly 30 days back', () => {
    expect(oldestIdToKeep(now).getTimestamp().getTime()).toBe(now.getTime() - 30 * DAY);
  });
});

test('a task late for weeks does not get its late notice again', async () => {
  const task = (name: string, lateDays: number) => ({
    _id: name, requestedName: name, assignedTo: 'user', status: 'assigned', createdAt: new Date(), deadlineAt: new Date(Date.now() - lateDays * DAY)
  });
  WorkflowCase.find.mockReturnValue({ select: () => ({ lean: async () => [task('old', 40), task('fresh', 1)] }) });
  const asked = jest.fn(async () => null);
  User.findOne.mockReturnValue({ select: asked });
  await checkWorkflowDeadlines({});
  expect(asked).toHaveBeenCalledTimes(1);
});
