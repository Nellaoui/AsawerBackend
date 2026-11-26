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

  test('a line sent to Wax with no wax units still prints', async () => {
    const item: any = { _id: 'i1', productId, size: '58', quantity: 1, stockQuantity: 0, printQuantity: 1, productionMethod: 'wax' };
    const { taken } = await run(item);
    expect(taken).toHaveLength(0);
    expect(item).toMatchObject({ stockQuantity: 0, printQuantity: 1 });
    expect(StockVariant.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('units already reserved from the other material are left as they are', async () => {
    const item: any = { _id: 'i1', productId, size: '58', quantity: 2, stockQuantity: 1, printQuantity: 1, inventoryVariantId: 'row-wax', productionMethod: 'resin' };
    const { taken } = await run(item);
    expect(taken).toHaveLength(0);
    expect(item.printQuantity).toBe(1);
  });

  test('another size is not used', async () => {
    const item: any = { _id: 'i1', productId, size: '54', quantity: 1, stockQuantity: 0, printQuantity: 1, productionMethod: 'resin' };
    const { taken } = await run(item);
    expect(taken).toHaveLength(0);
  });
});
