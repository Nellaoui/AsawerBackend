export {};

const Order = require('../models/Order');
const WorkflowCase = require('../models/WorkflowCase');
const { sweepMissingTasks } = require('../routes/orders');

const answer = (rows: any[]) => {
  const query: any = { sort: () => query, limit: () => query, select: () => query, lean: async () => rows };
  return query;
};

test('the first check reads every open order, the next ones only recent or failed orders', async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const stuck = { _id: '65a000000000000000000001', items: [{ _id: 'line', stockQuantity: 0, printQuantity: 1 }] };
  const find = jest.spyOn(Order, 'find').mockReturnValue(answer([stuck]));
  jest.spyOn(WorkflowCase, 'find').mockReturnValue(answer([]));
  // The repair opens a session; without a database it fails, so the order must be tried again.
  jest.spyOn(require('mongoose'), 'startSession').mockRejectedValue(new Error('offline'));

  await sweepMissingTasks({});
  expect((find.mock.calls[0] as any)[0].$or).toBeUndefined();

  await sweepMissingTasks({});
  const [recent, retry] = (find.mock.calls[1] as any)[0].$or;
  expect(recent.validatedAt.$gt.getTime()).toBeGreaterThan(Date.now() - 25 * 60 * 60 * 1000);
  expect(retry._id.$in).toEqual([stuck._id]);
});
