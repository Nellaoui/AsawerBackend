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
const takeChosenMethodStock = async ({ order, items, productById, actorId, session, limitByItem = null, excludeVariantIds = [] }) => {
  const lines = items.filter(item => Number(item.printQuantity || 0) > 0
    && ['wax', 'resin'].includes(item.productionMethod)
    && !item.braceletCount && !Number(item.assembleQuantity || 0));
  if (!lines.length) return [];

  const productIds = [...new Set(lines.map(item => String(item.productId)))];
  // Rows the stock team just reported empty are not looked at again.
  const excluded = new Set((excludeVariantIds || []).filter(Boolean).map(String));
  const variants = ((await StockVariant.find({ productIds: { $in: productIds } }).session(session)) || [])
    .filter(v => !excluded.has(String(v._id)));
  if (!variants.length) return [];

  const taken = [];
  for (const item of lines) {
    const product = productById.get(String(item.productId));
    if (!product || product.fulfillmentPolicy === 'print_on_demand' || Sartla.isSartlaType(product.type)) continue;
    const method = item.productionMethod;
    const other = method === 'wax' ? 'resin' : 'wax';
    const sizeKey = sizeKeyFor(product, item);
    const claspKey = productOptions.stockClaspFor(product.type, item.clasp);
    const rowFor = material => variants.find(v => (v.productIds || []).some(id => String(id) === String(product._id))
      && v.printMethod === material
      && v.sizeKey === sizeKey
      && (v.clasp || '') === claspKey
      && (v.width || '') === (item.width || ''));
    // The chosen material's shelf first; when it holds none, the other
    // material's shelf. A line holds one stock row, so a line that already
    // reserved units only tops up from that same row.
    let row;
    if (Number(item.stockQuantity || 0) > 0) {
      row = item.inventoryVariantId && variants.find(v => String(v._id) === String(item.inventoryVariantId));
    } else {
      const chosen = rowFor(method);
      row = chosen && available(chosen) > 0 ? chosen : rowFor(other);
    }
    if (!row) continue;
    const limit = limitByItem && limitByItem.has(String(item._id)) ? limitByItem.get(String(item._id)) : Number(item.printQuantity);
    const want = Math.min(available(row), Number(item.printQuantity), limit);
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
      notes: `Size ${item.size || '-'}: ${want} ${row.printMethod} unit(s) reserved for order ${order.orderNumber || order._id} (route ${method})`
    }], { session });
    taken.push({ item, taken: want, method: row.printMethod, otherMaterial: row.printMethod !== method, serial: product.serialNumber || product.name });
  }
  if (taken.length) {
    order.inventoryState = 'reserved';
    if (!order.inventoryReservedAt) order.inventoryReservedAt = new Date();
  }
  return taken;
};

/**
 * A print task waiting to print changed material (e.g. Resin -> Wax): the
 * shelf of the new material is checked again. Units found are reserved, the
 * print task gets smaller (or is cancelled when nothing is left to print) and
 * a stock check task collects them. Saves the order and the cases.
 * Returns the number of units taken from stock (0 when none).
 */
const takeStockForPrintCase = async ({ workflowCase, actorId, findTeamAssignee, targetMinutesForTeam, excludeVariantIds = [] }) => {
  const mongoose = require('mongoose');
  const Order = require('../models/Order');
  const WorkflowCase = require('../models/WorkflowCase');
  if (workflowCase.requestType !== 'print_required' || workflowCase.status !== 'ready_to_print') return 0;
  if (!workflowCase.orderId || !workflowCase.orderItemId || !['wax', 'resin'].includes(workflowCase.productionMethod)) return 0;

  // The reservation, the stock task, the print task and the order are saved
  // together: a failure leaves no units reserved without their order lines.
  const session = await mongoose.startSession();
  let outcome = 0;
  let liveCase = workflowCase;
  try {
    await session.withTransaction(async () => {
      outcome = 0;
      // Fresh copies on every attempt, so a retried transaction never counts twice.
      liveCase = workflowCase._id ? await WorkflowCase.findById(workflowCase._id).session(session) : workflowCase;
      if (!liveCase || liveCase.status !== 'ready_to_print' || liveCase.productionMethod !== workflowCase.productionMethod) return;
      const order = await Order.findById(liveCase.orderId).session(session);
      const item = order?.items?.id ? order.items.id(liveCase.orderItemId) : null;
      if (!order || !item || ['cancelled', 'shipped', 'delivered'].includes(order.status)) return;
      const product = await Product.findById(item.productId).session(session);
      if (!product) return;
      item.productionMethod = liveCase.productionMethod;
      const [result] = await takeChosenMethodStock({
        order, items: [item], productById: new Map([[String(product._id), product]]), actorId, session,
        limitByItem: new Map([[String(item._id), Number(liveCase.quantity || 0)]]),
        excludeVariantIds
      });
      if (!result) return;
      const taken = result.taken;
      const now = new Date();
      const note = `${taken} ${result.method} unit(s) found in stock before ${liveCase.productionMethod} printing`;

      let stockCase = await WorkflowCase.findOne({ orderId: order._id, orderItemId: item._id, requestType: 'stock_pick', status: 'stock_picking', archivedAt: null }).session(session);
      if (stockCase) {
        stockCase.quantity += taken;
        if (result.otherMaterial) stockCase.requirements = `${stockCase.requirements || ''} Take ${result.method.toUpperCase()} units: no ${liveCase.productionMethod} in stock.`.trim();
        stockCase.history.push({ actorId, action: 'stock_found_after_reroute', fromStatus: 'stock_picking', toStatus: 'stock_picking', note });
      } else {
        const assignee = await findTeamAssignee('stock', session);
        stockCase = new WorkflowCase({
          orderId: order._id, orderItemId: item._id, customerId: order.userId, productId: product._id,
          requestType: 'stock_pick', requestedName: product.name, quantity: taken, status: 'stock_picking',
          assignedTeam: 'stock', assignedTo: assignee?._id || null, assignedAt: assignee ? now : null, stageQueuedAt: now,
          taskKind: 'order', priority: liveCase.priority || 'normal', targetMinutes: targetMinutesForTeam('stock'),
          requirements: `Collect ${taken} reserved unit(s), size ${item.size || '-'}, from stock for this order.${result.otherMaterial ? ` Take ${result.method.toUpperCase()} units: no ${liveCase.productionMethod} in stock.` : ''}`,
          productionMethod: liveCase.productionMethod, customerApproval: 'not_required', createdBy: actorId,
          history: [{ actorId, action: 'stock_found_after_reroute', toStatus: 'stock_picking', note }]
        });
        order.workflowCaseIds.addToSet(stockCase._id);
      }

      liveCase.quantity = Number(liveCase.quantity || 0) - taken;
      if (liveCase.quantity <= 0) {
        liveCase.quantity = taken; // keep the original size on the cancelled task
        liveCase.status = 'cancelled';
        liveCase.assignedTeam = 'none';
        liveCase.assignedTo = null;
        liveCase.history.push({ actorId, action: 'stock_found_after_reroute', fromStatus: 'ready_to_print', toStatus: 'cancelled', note: `${note}; nothing left to print` });
      } else {
        liveCase.history.push({ actorId, action: 'stock_found_after_reroute', fromStatus: 'ready_to_print', toStatus: 'ready_to_print', note: `${note}; ${liveCase.quantity} still to print` });
      }
      item.fulfillmentStatus = item.printQuantity > 0 ? 'production' : 'stock_reserved';
      await stockCase.save({ session });
      await liveCase.save({ session });
      await order.save({ session });
      outcome = { taken, stockCase };
    });
  } finally {
    await session.endSession();
  }
  if (outcome && liveCase !== workflowCase) {
    // The caller answers with this task: show it as it is now.
    workflowCase.quantity = liveCase.quantity;
    workflowCase.status = liveCase.status;
    workflowCase.assignedTeam = liveCase.assignedTeam;
    workflowCase.assignedTo = liveCase.assignedTo;
  }
  return outcome;
};

module.exports = { takeChosenMethodStock, takeStockForPrintCase };
