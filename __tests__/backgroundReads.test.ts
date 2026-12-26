export {};

jest.mock('../models/WorkflowCase', () => ({ find: jest.fn() }));
jest.mock('../models/Notification', () => ({ create: jest.fn(async (doc: any) => ({ ...doc, _id: 'n' })), findOne: jest.fn() }));
jest.mock('../models/User', () => ({ findOne: jest.fn() }));
jest.mock('../utils/pushNotification', () => ({ sendPushToUser: jest.fn(async () => {}) }));

const WorkflowCase = require('../models/WorkflowCase');
const User = require('../models/User');
const Notification = require('../models/Notification');
const { refreshStepTimes } = require('../utils/stepTimes');
const { checkWorkflowDeadlines } = require('../utils/workflowNotifications');

const answer = (rows: any[]) => {
  const query: any = { sort: () => query, limit: () => query, select: () => query, lean: async () => rows };
  return query;
};
const finished = (id: string, status = 'completed') => ({
  _id: id, status, productionMethod: 'wax', productId: null,
  history: [{ action: 'status_changed', fromStatus: 'printing', queueMinutes: 0, workMinutes: 60, createdAt: new Date() }]
});

test('step times read everything once, then only the changed cases', async () => {
  WorkflowCase.find.mockReturnValueOnce(answer(['a', 'b', 'c', 'd'].map(id => finished(id))));
  expect(await refreshStepTimes()).toEqual({});
  expect(WorkflowCase.find.mock.calls[0][0].updatedAt).toBeUndefined();

  // The four cases of the first read still count beside the new one.
  WorkflowCase.find.mockReturnValueOnce(answer([finished('e'), finished('a')]));
  expect((await refreshStepTimes())['printing:wax']).toEqual({ minutes: 60, samples: 5 });
  expect(WorkflowCase.find.mock.calls[1][0].updatedAt.$gt).toBeInstanceOf(Date);

  // A cancelled case no longer counts, which leaves too few to learn from.
  WorkflowCase.find.mockReturnValueOnce(answer([finished('a', 'cancelled')]));
  expect(await refreshStepTimes()).toEqual({});
});

test('when too many cases changed at once, older ones are not trusted any more', async () => {
  WorkflowCase.find.mockReturnValueOnce(answer(['p', 'q', 'r', 's', 't'].map(id => finished(id))));
  expect((await refreshStepTimes())['printing:wax'].minutes).toBe(60);
  WorkflowCase.find.mockReturnValueOnce(answer(Array.from({ length: 5000 }, (_, i) => finished(`x${i}`, 'cancelled'))));
  expect(await refreshStepTimes()).toEqual({});
});

test('a late notice is saved once and not looked up again', async () => {
  const late = { _id: 'late', requestedName: 'late', assignedTo: 'user', status: 'printing', createdAt: new Date(), deadlineAt: new Date(Date.now() - 3600000) };
  WorkflowCase.find.mockReturnValue(answer([late]));
  User.findOne.mockReturnValue({ select: async () => ({ _id: 'user', role: 'admin' }) });
  await checkWorkflowDeadlines({});
  await checkWorkflowDeadlines({});
  expect(Notification.create).toHaveBeenCalledTimes(1);
  expect(User.findOne).toHaveBeenCalledTimes(1);

  // Given to someone else, the new person gets their own notice.
  WorkflowCase.find.mockReturnValue(answer([{ ...late, assignedTo: 'other' }]));
  await checkWorkflowDeadlines({});
  expect(Notification.create).toHaveBeenCalledTimes(2);

  // An hour later it is checked again (an account may have been switched back on).
  jest.useFakeTimers({ now: Date.now() + 61 * 60 * 1000 });
  await checkWorkflowDeadlines({});
  expect(User.findOne).toHaveBeenCalledTimes(3);
  jest.useRealTimers();
});
