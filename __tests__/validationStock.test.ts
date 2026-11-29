export {};

const StockVariant = require('../models/StockVariant');
const Product = require('../models/Product');
const InventoryMovement = require('../models/InventoryMovement');
const { takeChosenMethodStock } = require('../utils/validationStock');

const query = (value: any) => {
  const q: any = {};
  ['session', 'select', 'lean'].forEach(name => { q[name] = jest.fn(() => q); });
  q.then = (resolve: any, reject: any) => Promise.resolve(value).then(resolve, reject);
  return q;
};

const productId = '507f1f77bcf86cd799439041';
const product = { _id: productId, name: 'BRA ROB M9', serialNumber: 'BRA ROB M9', type: 'bracelet' };
const row = (printMethod: string, onHand: number, extra: any = {}) => ({
  _id: `row-${printMethod}`, productIds: [productId], printMethod, sizeKey: '58', clasp: '', width: '', onHandQuantity: onHand, reservedQuantity: 0, ...extra
});

describe('Customer Service picks Wax or Resin: that stock is checked again', () => {
  let rows: any[];
  beforeEach(() => {
    rows = [row('wax', 0), row('resin', 2)];
    jest.spyOn(StockVariant, 'find').mockImplementation(() => query(rows));
    jest.spyOn(StockVariant, 'findOneAndUpdate').mockImplementation(((filter: any, update: any) => {
      const found = rows.find(r => r._id === filter._id);
      return query(found ? { ...found, reservedQuantity: found.reservedQuantity + update.$inc.reservedQuantity } : null);
    }) as any);
    jest.spyOn(Product, 'updateMany').mockImplementation((() => query({})) as any);
    jest.spyOn(InventoryMovement, 'create').mockImplementation((async () => []) as any);
  });
  afterEach(() => jest.restoreAllMocks());

  const run = (item: any) => {
    const order: any = { _id: 'o1', orderNumber: 'ASW-1', inventoryState: 'not_required', items: [item] };
    return takeChosenMethodStock({ order, items: [item], productById: new Map([[productId, product]]), actorId: 'cs', session: null })
      .then((taken: any[]) => ({ order, taken }));
  };

  test('a line sent to Resin takes the resin units the shelf holds', async () => {
    const item: any = { _id: 'i1', productId, size: '58', quantity: 3, stockQuantity: 0, printQuantity: 3, productionMethod: 'resin' };
    const { order, taken } = await run(item);
    expect(taken).toHaveLength(1);
    expect(item).toMatchObject({ stockQuantity: 2, printQuantity: 1, inventoryVariantId: 'row-resin' });
    expect(order.inventoryState).toBe('reserved');
    expect(InventoryMovement.create).toHaveBeenCalledWith([expect.objectContaining({ type: 'order_reserved', quantity: -2 })], expect.anything());
  });

  test('a line sent to Wax with no wax units takes the resin units instead', async () => {
    const item: any = { _id: 'i1', productId, size: '58', quantity: 1, stockQuantity: 0, printQuantity: 1, productionMethod: 'wax' };
    const { taken } = await run(item);
    expect(taken[0]).toMatchObject({ taken: 1, method: 'resin', otherMaterial: true });
    expect(item).toMatchObject({ stockQuantity: 1, printQuantity: 0, inventoryVariantId: 'row-resin', productionMethod: 'wax' });
  });

  test('the chosen material comes first when both are on the shelf', async () => {
    rows[0].onHandQuantity = 5;
    const item: any = { _id: 'i1', productId, size: '58', quantity: 1, stockQuantity: 0, printQuantity: 1, productionMethod: 'wax' };
    const { taken } = await run(item);
    expect(taken[0]).toMatchObject({ method: 'wax', otherMaterial: false });
  });

  test('neither material on the shelf: it prints', async () => {
    rows[1].onHandQuantity = 0;
    const item: any = { _id: 'i1', productId, size: '58', quantity: 1, stockQuantity: 0, printQuantity: 1, productionMethod: 'wax' };
    const { taken } = await run(item);
    expect(taken).toHaveLength(0);
    expect(item.printQuantity).toBe(1);
    expect(StockVariant.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('a line with reserved units only tops up from that same row', async () => {
    const item: any = { _id: 'i1', productId, size: '58', quantity: 2, stockQuantity: 1, printQuantity: 1, inventoryVariantId: 'row-wax', productionMethod: 'resin' };
    const { taken } = await run(item);
    expect(taken).toHaveLength(0);
    expect(item.printQuantity).toBe(1);
  });

  test('a row the stock team found empty is skipped: the other material is used', async () => {
    rows[0].onHandQuantity = 5;
    const item: any = { _id: 'i1', productId, size: '58', quantity: 1, stockQuantity: 0, printQuantity: 1, productionMethod: 'wax' };
    const order: any = { _id: 'o1', items: [item] };
    const taken = await takeChosenMethodStock({ order, items: [item], productById: new Map([[productId, product]]), actorId: 'stock', session: null, excludeVariantIds: ['row-wax'] });
    expect(taken[0]).toMatchObject({ method: 'resin', otherMaterial: true });
  });

  test('another size is not used', async () => {
    const item: any = { _id: 'i1', productId, size: '54', quantity: 1, stockQuantity: 0, printQuantity: 1, productionMethod: 'resin' };
    const { taken } = await run(item);
    expect(taken).toHaveLength(0);
  });
});

describe('A print task switched to the other material checks that stock again', () => {
  const Order = require('../models/Order');
  const WorkflowCase = require('../models/WorkflowCase');
  const { takeStockForPrintCase } = require('../utils/validationStock');
  let order: any;
  let item: any;
  let printCase: any;
  let rows: any[];

  beforeEach(() => {
    rows = [row('wax', 3), row('resin', 0)];
    item = { _id: 'i1', productId, size: '58', quantity: 2, stockQuantity: 0, printQuantity: 2, productionMethod: 'wax', fulfillmentStatus: 'production' };
    order = { _id: 'o1', orderNumber: 'ASW-1', userId: 'u1', status: 'confirmed', inventoryState: 'not_required', items: Object.assign([item], { id: () => item }), workflowCaseIds: { addToSet: jest.fn() }, save: jest.fn() };
    printCase = { requestType: 'print_required', status: 'ready_to_print', productionMethod: 'wax', orderId: 'o1', orderItemId: 'i1', quantity: 2, history: [], save: jest.fn() };
    const mongoose = require('mongoose');
    jest.spyOn(mongoose, 'startSession').mockResolvedValue({ withTransaction: async (work: () => Promise<void>) => work(), endSession: jest.fn() });
    jest.spyOn(Order, 'findById').mockImplementation(() => query(order));
    jest.spyOn(Product, 'findById').mockImplementation(() => query(product));
    jest.spyOn(WorkflowCase, 'findOne').mockImplementation(() => query(null));
    jest.spyOn(WorkflowCase.prototype, 'save').mockImplementation(async function (this: any) { return this; });
    jest.spyOn(StockVariant, 'find').mockImplementation(() => query(rows));
    jest.spyOn(StockVariant, 'findOneAndUpdate').mockImplementation(((filter: any, update: any) => {
      const found = rows.find(r => r._id === filter._id);
      return query(found ? { ...found, reservedQuantity: found.reservedQuantity + update.$inc.reservedQuantity } : null);
    }) as any);
    jest.spyOn(Product, 'updateMany').mockImplementation((() => query({})) as any);
    jest.spyOn(InventoryMovement, 'create').mockImplementation((async () => []) as any);
  });
  afterEach(() => jest.restoreAllMocks());

  const run = () => takeStockForPrintCase({ workflowCase: printCase, actorId: 'boss', findTeamAssignee: async () => ({ _id: 'stock-user' }), targetMinutesForTeam: () => 30 });

  test('resin sent to wax: wax units on the shelf go to the stock check, the print task is cancelled', async () => {
    const result: any = await run();
    expect(result.taken).toBe(2);
    expect(result.stockCase).toMatchObject({ requestType: 'stock_pick', status: 'stock_picking', quantity: 2 });
    expect(printCase.status).toBe('cancelled');
    expect(item).toMatchObject({ stockQuantity: 2, printQuantity: 0, inventoryVariantId: 'row-wax', fulfillmentStatus: 'stock_reserved' });
    expect(order.save).toHaveBeenCalled();
  });

  test('only part on the shelf: the print task keeps the rest', async () => {
    rows[0].onHandQuantity = 1;
    const result: any = await run();
    expect(result.taken).toBe(1);
    expect(printCase).toMatchObject({ status: 'ready_to_print', quantity: 1 });
    expect(item).toMatchObject({ stockQuantity: 1, printQuantity: 1 });
  });

  test('the new material is empty: the old material on the shelf is used', async () => {
    rows[0].onHandQuantity = 0;
    rows[1].onHandQuantity = 2;
    const result: any = await run();
    expect(result.taken).toBe(2);
    expect(result.stockCase.requirements).toContain('Take RESIN units');
  });

  test('nothing on either shelf: nothing changes', async () => {
    rows[0].onHandQuantity = 0;
    expect(await run()).toBe(0);
    expect(printCase.status).toBe('ready_to_print');
    expect(order.save).not.toHaveBeenCalled();
  });
});
