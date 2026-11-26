const StockVariant = require('../models/StockVariant');
const Product = require('../models/Product');
const InventoryMovement = require('../models/InventoryMovement');
const { normalizeStockSize } = require('./stockReference');
const productOptions = require('./productOptions');
const Sartla = require('./sartla');

const available = variant => Math.max(Number(variant.onHandQuantity || 0) - Number(variant.reservedQuantity || 0), 0);

// The stock row of the exact size, clasp and width an order line asks for.
const sizeKeyFor = (product, item) => normalizeStockSize(item.size)
  || (productOptions.typeHasSizes(product.type) ? '' : normalizeStockSize(productOptions.ONE_SIZE));

/**
 * When Customer Service picks Wax or Resin, the stock of THAT material is
 * checked again before anything goes to printing. The order was placed with the
 * product's default route, so units of the chosen material (or units added to
 * the shelf since) were never looked at. What the shelf now holds is reserved
 * and goes to the stock check; only the rest is printed.
 *
 * Returns the lines that took stock: [{ item, taken, method }].
 */
const takeChosenMethodStock = async ({ order, items, productById, actorId, session }) => {
  const lines = items.filter(item => Number(item.printQuantity || 0) > 0
    && ['wax', 'resin'].includes(item.productionMethod)
    && !item.braceletCount && !Number(item.assembleQuantity || 0));
  if (!lines.length) return [];

  const productIds = [...new Set(lines.map(item => String(item.productId)))];
  const variants = await StockVariant.find({ productIds: { $in: productIds } }).session(session);
  if (!variants || !variants.length) return [];

  const taken = [];
  for (const item of lines) {
    const product = productById.get(String(item.productId));
    if (!product || product.fulfillmentPolicy === 'print_on_demand' || Sartla.isSartlaType(product.type)) continue;
    const method = item.productionMethod;
    // A line holds one stock row. Units already reserved from the other
    // material stay as they are.
    if (Number(item.stockQuantity || 0) > 0) {
      const reserved = item.inventoryVariantId && variants.find(v => String(v._id) === String(item.inventoryVariantId));
      if (!reserved || reserved.printMethod !== method) continue;
    }
    const sizeKey = sizeKeyFor(product, item);
    const claspKey = productOptions.stockClaspFor(product.type, item.clasp);
    const row = variants.find(v => (v.productIds || []).some(id => String(id) === String(product._id))
      && v.printMethod === method
      && v.sizeKey === sizeKey
      && (v.clasp || '') === claspKey
      && (v.width || '') === (item.width || ''));
    if (!row) continue;
    const want = Math.min(available(row), Number(item.printQuantity));
    if (want <= 0) continue;
    const updated = await StockVariant.findOneAndUpdate(
      { _id: row._id, $expr: { $gte: [{ $subtract: ['$onHandQuantity', '$reservedQuantity'] }, want] } },
      { $inc: { reservedQuantity: want } },
      { new: true, session }
    );
    if (!updated) continue; // another order took it first: print as before
    await Product.updateMany({ _id: { $in: updated.productIds } }, { $inc: { stock: -want, reservedStock: want } }, { session });
    row.reservedQuantity = updated.reservedQuantity; // the next line of this order sees it
    const before = available(row) + want;
    item.inventoryVariantId = row._id;
    item.stockQuantity = Number(item.stockQuantity || 0) + want;
    item.printQuantity = Number(item.printQuantity) - want;
    await InventoryMovement.create([{
      productId: product._id,
      orderId: order._id,
      actorId,
      type: 'order_reserved',
      quantity: -want,
      stockBefore: before,
      stockAfter: before - want,
      notes: `Size ${item.size || '-'}: ${want} ${method} unit(s) reserved when Customer Service confirmed order ${order.orderNumber || order._id}`
    }], { session });
    taken.push({ item, taken: want, method, serial: product.serialNumber || product.name });
  }
  if (taken.length) {
    order.inventoryState = 'reserved';
    if (!order.inventoryReservedAt) order.inventoryReservedAt = new Date();
  }
  return taken;
};

module.exports = { takeChosenMethodStock };
