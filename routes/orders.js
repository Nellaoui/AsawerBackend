const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Order = require('../models/Order');
const Catalog = require('../models/Catalog');
const Product = require('../models/Product');
const Notification = require('../models/Notification');
const InventoryMovement = require('../models/InventoryMovement');
const WorkflowCase = require('../models/WorkflowCase');
const AuditLog = require('../models/AuditLog');
const StockVariant = require('../models/StockVariant');
const User = require('../models/User');
const Wishlist = require('../models/Wishlist');
const { auth, operationsAuth } = require('../middlewares/auth');
const { sendPushToUser } = require('../utils/pushNotification');
const { ensurePickupCode } = require('../utils/pickupCode');
const { findTeamAssignee } = require('../utils/workflowAssignment');
const { teamForStatus, targetMinutesForTeam } = require('../utils/workflowRules');
const { planPrintTask, planStockTask } = require('../utils/orderWorkflowRoute');
const { notifyCaseAssignment, notifyTaskRemoved, notifyUsers, activeAdminIds } = require('../utils/workflowNotifications');
const { isManagerAccount } = require('../utils/customerPhones');
const { catalogIncludesProduct, catalogProductIdSet } = require('../utils/catalogMembership');
const { normalizeStockSize } = require('../utils/stockReference');
const productOptions = require('../utils/productOptions');
const Sartla = require('../utils/sartla');
const { progressForOrders } = require('../utils/customerProgress');
const { takeChosenMethodStock } = require('../utils/validationStock');

const safelyNotify = async (operation) => {
  try {
    return await operation();
  } catch (error) {
    console.error('Order workflow notification failed:', error);
    return null;
  }
};

// Runs alerts and pushes once the answer has gone out, so the person who
// pressed the button does not wait for them. 'close' also fires if they have
// already left.
const afterAnswer = (res, operation) => {
  if (typeof res?.once === 'function') res.once('close', () => { safelyNotify(operation); });
  else safelyNotify(operation);
};

const ORDER_TRANSITIONS = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['picking', 'packed', 'shipped', 'cancelled'],
  picking: ['packed', 'shipped', 'cancelled'],
  packed: ['shipped', 'cancelled'],
  shipped: ['delivered'],
  delivered: [],
  cancelled: []
};

const canManageOperations = (user) => Boolean(
  user?.isAdmin || ['admin', 'employee'].includes(user?.role)
);

// The owner, an admin or the boss decides on customer cancel requests.
const managerAuth = (req, res, next) => operationsAuth(req, res, () => {
  if (!isManagerAccount(req.user)) {
    return res.status(403).json({ message: 'Only the owner or the boss can decide on cancel requests.' });
  }
  return next();
});

const canViewAllOrders = (user) => Boolean(
  user?.isAdmin
  || user?.role === 'admin'
  || (user?.role === 'employee' && ['customer_service', 'boss'].includes(user?.workRole))
);

const canValidateOrders = (user) => Boolean(
  user?.isAdmin
  || user?.role === 'admin'
  || (user?.role === 'employee' && ['customer_service', 'boss'].includes(user?.workRole))
);

const { unpickedQuantity, quantitiesByProduct, releaseReservedInventory } = require('../utils/orderInventory');

// A customer sees the sartla they ordered, not the bracelets the shop uses to
// make it: those lines are free and only matter to the workshop.
const withoutSartlaParts = (order) => {
  const value = order && order.toObject ? order.toObject() : order;
  if (!value || !Array.isArray(value.items)) return value;
  return { ...value, items: value.items.filter(item => !item.partOfItemId) };
};

const commitReservedInventory = async (order, session) => {
  if (order.inventoryState !== 'reserved') return;

  for (const item of order.items) {
    const quantity = unpickedQuantity(item);
    if (!item.inventoryVariantId || quantity <= 0) continue;
    const variant = await StockVariant.findOneAndUpdate(
      {
        _id: item.inventoryVariantId,
        reservedQuantity: { $gte: quantity },
        onHandQuantity: { $gte: quantity }
      },
      { $inc: { reservedQuantity: -quantity, onHandQuantity: -quantity } },
      { new: true, session }
    );
    if (!variant) {
      const error = new Error('Reserved size inventory is inconsistent; shipment was stopped');
      error.statusCode = 409;
      throw error;
    }
    await Product.updateMany(
      { _id: { $in: variant.productIds } },
      { $inc: { reservedStock: -quantity } },
      { session }
    );
  }

  for (const [productId, quantity] of quantitiesByProduct(order.items)) {
    const result = await Product.updateOne(
      { _id: productId, reservedStock: { $gte: quantity } },
      { $inc: { reservedStock: -quantity } },
      { session }
    );
    if (result.modifiedCount !== 1) {
      const error = new Error('Reserved inventory is inconsistent; shipment was stopped');
      error.statusCode = 409;
      throw error;
    }
  }

  order.inventoryState = 'committed';
  order.inventoryCommittedAt = new Date();
};

const transitionOrder = async (orderId, nextStatus, actorId) => {
  const session = await mongoose.startSession();
  let updatedOrder;

  try {
    await session.withTransaction(async () => {
      const order = await Order.findById(orderId).session(session);
      if (!order) {
        const error = new Error('Order not found');
        error.statusCode = 404;
        throw error;
      }

      if (order.status === nextStatus) {
        updatedOrder = order;
        return;
      }

      const allowed = ORDER_TRANSITIONS[order.status] || [];
      if (!allowed.includes(nextStatus)) {
        const error = new Error(`Order cannot move from ${order.status} to ${nextStatus}`);
        error.statusCode = 409;
        throw error;
      }

      // Confirming here would skip Customer Service's check, which is what
      // creates the stock and printing tasks.
      if (nextStatus === 'confirmed' && order.validationCaseId && order.validationStatus === 'pending') {
        const error = new Error('Confirm this order from its Customer Service validation task');
        error.statusCode = 409;
        throw error;
      }

      if (nextStatus === 'cancelled') {
        await releaseReservedInventory(order, actorId, session);
        await WorkflowCase.updateMany(
          { orderId: order._id, status: { $nin: ['completed', 'cancelled', 'rejected'] } },
          {
            $set: { status: 'cancelled', assignedTeam: 'none', assignedTo: null },
            $push: { history: { actorId, action: 'order_cancelled', toStatus: 'cancelled', note: 'Parent order was cancelled' } }
          },
          { session }
        );
        // Finished tasks (like the order confirmation) keep their status but say
        // the order was cancelled, so the portal shows why the order left every stage.
        await WorkflowCase.updateMany(
          { orderId: order._id, status: 'completed' },
          { $push: { history: { actorId, action: 'order_cancelled', toStatus: 'completed', note: 'The order was cancelled after this step' } } },
          { session }
        );
      } else if (nextStatus === 'shipped') {
        await commitReservedInventory(order, session);
      }

      if (['packed', 'shipped'].includes(nextStatus) && order.workflowCaseIds?.length) {
        const openCases = await WorkflowCase.countDocuments({
          _id: { $in: order.workflowCaseIds },
          status: { $nin: ['completed', 'cancelled'] }
        }).session(session);
        if (openCases > 0) {
          const error = new Error(`${openCases} production or customer-service task(s) must be completed before packing`);
          error.statusCode = 409;
          throw error;
        }
      }

      order.status = nextStatus;
      await order.save({ session });
      updatedOrder = order;
    });

    return updatedOrder;
  } finally {
    await session.endSession();
  }
};

// Validation middleware for order creation
const validateOrderData = (req, res, next) => {
  const { catalogId, items } = req.body;

  if (!catalogId) {
    return res.status(400).json({ message: 'Catalog ID is required' });
  }

  if (!items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ message: 'Order items are required' });
  }

  // Validate each item
  for (const item of items) {
    if (!item.productId || !Number.isInteger(Number(item.quantity)) || Number(item.quantity) < 1) {
      return res.status(400).json({ 
        message: 'Each item must have productId and quantity >= 1' 
      });
    }
  }

  next();
};

const createFulfillmentCases = async (order, productById, actorId, session, items = order.items, waxEmployeeId = null) => {
  const createdCases = [];
  for (const orderItem of items) {
    const product = productById.get(String(orderItem.productId));
    if (!product) {
      const error = new Error(`Product for ${orderItem.name} no longer exists`);
      error.statusCode = 409;
      throw error;
    }
    // A bracelet made for a sartla says so on its tasks, so packing puts the set together.
    const forSartla = orderItem.partOfName ? ` Part of ${orderItem.partOfName}.` : '';

    if (Number(orderItem.stockQuantity || 0) > 0) {
      const assignedTo = await findTeamAssignee('stock', session);
      const now = new Date();
      const stockPlan = planStockTask(orderItem);
      const cases = await WorkflowCase.create([{
        orderId: order._id,
        orderItemId: orderItem._id,
        customerId: order.userId,
        productId: product._id,
        requestType: 'stock_pick',
        requestedName: product.name,
        quantity: stockPlan.quantity,
        status: 'stock_picking',
        assignedTeam: 'stock',
        assignedTo: assignedTo?._id || null,
        assignedAt: assignedTo ? now : null,
        stageQueuedAt: now,
        taskKind: 'order',
        priority: 'normal',
        targetMinutes: targetMinutesForTeam('stock'),
        requirements: `${stockPlan.requirements}${forSartla}`,
        // Carry Customer Service's route so the Wax/Resin filters include stock
        // work, and so a unit missing from the shelf is printed on that route.
        productionMethod: ['wax', 'resin'].includes(orderItem.productionMethod) ? orderItem.productionMethod : 'undecided',
        customerApproval: 'not_required',
        createdBy: actorId,
        history: [{ actorId, action: 'created_after_validation', toStatus: 'stock_picking', note: `Customer Service approved order ${order.orderNumber || order._id}` }]
      }], { session });
      const stockCase = cases[0];
      orderItem.workflowCaseId = stockCase._id;
      order.workflowCaseIds.push(stockCase._id);
      createdCases.push(stockCase);
    }

    if (!orderItem.printQuantity) continue;
    const { status: caseStatus, assignedTeam, hasPortalModel } = planPrintTask(product, orderItem);
    const chosenWax = assignedTeam === 'wax_print' && waxEmployeeId ? waxEmployeeId : null;
    const assignedTo = await findTeamAssignee(assignedTeam, session, { preferredId: chosenWax });
    if (chosenWax && !assignedTo) {
      const error = new Error('The chosen wax employee is not available. Choose another one.');
      error.statusCode = 409;
      throw error;
    }
    const now = new Date();
    const cases = await WorkflowCase.create([{
      orderId: order._id,
      orderItemId: orderItem._id,
      customerId: order.userId,
      productId: product._id,
      requestType: 'print_required',
      requestedName: product.name,
      quantity: orderItem.printQuantity,
      status: caseStatus,
      assignedTeam,
      assignedTo: assignedTo?._id || null,
      assignedAt: assignedTo ? now : null,
      stageQueuedAt: now,
      targetMinutes: targetMinutesForTeam(assignedTeam),
      requirements: `Print ${orderItem.printQuantity} unit(s), size ${orderItem.size || '-'}, for this order using the manufacturer application. If the 3D file is unavailable, mark this task Blocked and give the reason.${forSartla}`,
      productionMethod: orderItem.productionMethod,
      customerApproval: 'not_required',
      modelVersions: hasPortalModel ? [{
        version: product.modelVersion || 1,
        fileName: product.modelFileName || 'Approved model',
        fileUrl: product.modelFileUrl,
        uploadedBy: product.createdBy || actorId,
        isPrintReady: true
      }] : [],
      createdBy: actorId,
      history: [{ actorId, action: 'created_after_validation', toStatus: caseStatus, note: `Customer Service approved order ${order.orderNumber || order._id}. ${Number(orderItem.stockQuantity || 0) === 0 ? 'No finished stock was reserved; stock picking was automatically skipped.' : 'Reserved stock has a separate picking task.'}` }]
    }], { session });
    const printCase = cases[0];
    orderItem.workflowCaseId = printCase._id;
    order.workflowCaseIds.push(printCase._id);
    createdCases.push(printCase);
  }
  return createdCases;
};

// The same customer sending the same cart again within minutes is almost always a double press
// or a retry (13 identical orders arrived within 3 minutes on 2026-10-06). The server refuses it.
const DUPLICATE_ORDER_WINDOW_MS = 3 * 60 * 1000;
const orderLinesKey = lines => (lines || [])
  .filter(line => !line.partOfItemId)
  .map(line => [line.productId?._id || line.productId, Number(line.quantity), line.size, line.clasp, line.height, line.width, line.braceletCount].map(value => String(value ?? '')).join('|'))
  .sort()
  .join(';');
const findRecentDuplicateOrder = async (userId, items) => {
  // Lines without a size get the product's only size, as the order itself will.
  const validIds = [...new Set((items || []).map(line => String(line.productId)).filter(id => mongoose.Types.ObjectId.isValid(id)))];
  const sizedProducts = validIds.length ? await Product.find({ _id: { $in: validIds } }).select('type availableSizes availableWidths').lean() : [];
  const onlySizeById = new Map(sizedProducts.map(product => [String(product._id), productOptions.typeHasSizes(product.type) && !Sartla.isSartlaType(product.type) ? productOptions.onlySizeOf(product) : '']));
  const productById = new Map(sizedProducts.map(product => [String(product._id), product]));
  // An old app's height ("7mm") is stored as the width, so compare it as the width too.
  const wanted = orderLinesKey((items || []).map(line => {
    const { height: _height, ...rest } = line;
    const withWidth = { ...rest, width: productOptions.widthFromLine(line, productById.get(String(line.productId))) || line.width };
    return String(line.size ?? '').trim() ? withWidth : { ...withWidth, size: onlySizeById.get(String(line.productId)) || line.size };
  }));
  const recent = await Order.find({
    userId,
    status: { $ne: 'cancelled' },
    createdAt: { $gte: new Date(Date.now() - DUPLICATE_ORDER_WINDOW_MS) }
  }).select('orderNumber items createdAt').lean();
  return recent.find(order => orderLinesKey(order.items) === wanted) || null;
};
router.findRecentDuplicateOrder = findRecentDuplicateOrder;

// POST / - Create order (authenticated users)
router.post('/', auth, validateOrderData, async (req, res) => {
  try {
    const { catalogId, items, notes } = req.body;
    const requestedSubmissionKey = String(req.get('Idempotency-Key') || req.body.submissionKey || '').trim().slice(0, 160);
    const submissionKey = requestedSubmissionKey || `server-${new mongoose.Types.ObjectId()}`;
    const existingOrder = requestedSubmissionKey
      ? await Order.findOne({ userId: req.user.id, submissionKey: requestedSubmissionKey })
      : null;
    if (existingOrder) {
      await existingOrder.populate('catalogId', 'name description');
      await existingOrder.populate('items.productId', 'name imageUrl size serialNumber weight showWeight type');
      return res.status(200).json(withoutSartlaParts(existingOrder));
    }
    const duplicateOrder = await findRecentDuplicateOrder(req.user.id, items);
    if (duplicateOrder) {
      return res.status(409).json({
        message: `You already sent this same order a moment ago${duplicateOrder.orderNumber ? ` (${duplicateOrder.orderNumber})` : ''}. Check My orders. If you really want it twice, wait 3 minutes and send it again.`,
        code: 'DUPLICATE_ORDER'
      });
    }
    const orderNumber = `ASW-${new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Casablanca' }).format(new Date()).replaceAll('-', '')}-${new mongoose.Types.ObjectId().toString().slice(-8).toUpperCase()}`;
    const orderingUser = await User.findById(req.user.id).select('forcedProductionMethod').lean();
    const forcedProductionMethod = ['wax', 'resin'].includes(orderingUser?.forcedProductionMethod)
      ? orderingUser.forcedProductionMethod
      : null;

    // Check if catalog exists and user has access
    const catalog = await Catalog.findById(catalogId);
    if (!catalog) {
      return res.status(404).json({ message: 'Catalog not found' });
    }

    if (!catalog.hasUserAccess(req.user.id)) {
      return res.status(403).json({ message: 'Access denied to catalog' });
    }

    const requestedProductIds = items.map(item => String(item.productId));
    if (requestedProductIds.some(id => !mongoose.Types.ObjectId.isValid(id))) {
      return res.status(400).json({ message: 'One or more product IDs are invalid' });
    }

    const session = await mongoose.startSession();
    let order;

    try {
      await session.withTransaction(async () => {
        const uniqueProductIds = [...new Set(requestedProductIds)];

        // Uncounted products start at zero until an employee records real stock.
        await Product.updateMany(
          { _id: { $in: uniqueProductIds }, stock: { $exists: false } },
          { $set: { stock: 0 } },
          { session }
        );

        const products = await Product.find({ _id: { $in: uniqueProductIds } }).session(session);
        const productById = new Map(products.map(product => [String(product._id), product]));
        const catalogProductIds = catalogProductIdSet(catalog);

        if (products.length !== uniqueProductIds.length) {
          const missingId = uniqueProductIds.find(id => !productById.has(id));
          const error = new Error(`Product ${missingId} not found`);
          error.statusCode = 404;
          throw error;
        }

        // A sartla short of finished stock is made from its bracelets, so
        // those bracelets are loaded too, whatever catalogue they sit in.
        const braceletIds = [...new Set(products
          .filter(product => Sartla.isSartlaType(product.type))
          .flatMap(product => (product.sartlaSets || []).flatMap(set => (set.bracelets || []).map(item => String(item.productId))))
          .filter(id => !productById.has(id)))];
        if (braceletIds.length) {
          await Product.updateMany(
            { _id: { $in: braceletIds }, stock: { $exists: false } },
            { $set: { stock: 0 } },
            { session }
          );
          const bracelets = await Product.find({ _id: { $in: braceletIds } }).session(session);
          for (const bracelet of bracelets) productById.set(String(bracelet._id), bracelet);
        }
        const stockProductIds = [...productById.keys()];

        const stockVariants = await StockVariant.find({
          productIds: { $in: stockProductIds }
        }).session(session);
        const variantsByProduct = new Map(stockProductIds.map(productId => [productId, []]));
        for (const variant of stockVariants) {
          for (const linkedProductId of variant.productIds || []) {
            const productId = String(linkedProductId);
            if (variantsByProduct.has(productId)) variantsByProduct.get(productId).push(variant);
          }
        }

        // One entry per order line. Bracelet lines for a sartla are appended
        // while the loop runs, once it is known how many sartlas the shelf
        // cannot cover.
        const lines = items.map(item => ({
          productId: String(item.productId),
          quantity: Number(item.quantity),
          size: item.size,
          clasp: item.clasp,
          width: productOptions.widthFromLine(item, productById.get(String(item.productId))),
          braceletCount: item.braceletCount
        }));

        const allocationByItem = [];
        for (let itemIndex = 0; itemIndex < lines.length; itemIndex++) {
          const line = lines[itemIndex];
          const productId = line.productId;
          const product = productById.get(productId);
          const quantity = line.quantity;
          const isPart = Boolean(line.partOfItemId);
          if (!product) {
            const error = new Error(`A bracelet of ${line.partOfName} no longer exists. Fix its bracelet list in the portal.`);
            error.statusCode = 409;
            throw error;
          }
          // Catalog.products is the authoritative membership list shown to the
          // customer. A product can be featured in more than one catalog while
          // Product.catalogId continues to identify its primary catalog.
          // A sartla's bracelets are internal and need not be in the catalogue.
          if (!isPart && !catalogIncludesProduct(catalogProductIds, productId)) {
            const error = new Error(`Product ${product.name} is not in this catalog`);
            error.statusCode = 400;
            throw error;
          }
          if (!isPart && !product.isActive) {
            const error = new Error(`Product ${product.name} is not available`);
            error.statusCode = 409;
            throw error;
          }

          const isSartla = !isPart && Sartla.isSartlaType(product.type);
          // A collier or gourmette with widths ticked is ordered in one of those widths.
          const offeredWidths = isPart ? [] : (product.availableWidths || []).map(productOptions.cleanWidth).filter(Boolean);
          if (offeredWidths.length) {
            const wantedWidth = productOptions.cleanWidth(line.width);
            if (!offeredWidths.includes(wantedWidth)) {
              const error = new Error(wantedWidth
                ? `${product.name} is not made in ${wantedWidth} mm. Choose ${offeredWidths.join(', ')} mm`
                : `Choose a width (${offeredWidths.join(', ')} mm) for ${product.name}`);
              error.statusCode = 400;
              error.code = 'WIDTH_REQUIRED';
              throw error;
            }
            line.width = wantedWidth;
          } else {
            line.width = '';
          }
          let sartlaSet = null;
          if (isSartla) {
            const offered = Sartla.offeredCounts(product);
            if (!offered.length) {
              const error = new Error(`${product.name} is not ready to order yet`);
              error.statusCode = 409;
              throw error;
            }
            // An app too old to ask gets the smallest set.
            const wantedCount = line.braceletCount === undefined || line.braceletCount === null || line.braceletCount === ''
              ? offered[0]
              : Number(line.braceletCount);
            if (!offered.includes(wantedCount)) {
              const error = new Error(`Choose ${offered.join(', ')} bracelets for ${product.name}`);
              error.statusCode = 400;
              error.code = 'BRACELET_COUNT_REQUIRED';
              throw error;
            }
            line.braceletCount = wantedCount;
            line._id = new mongoose.Types.ObjectId();
            sartlaSet = Sartla.setFor(product, wantedCount);
          }

          const productVariants = variantsByProduct.get(productId) || [];
          // A product with a single size (e.g. "ONE SIZE") needs no choice: an
          // app that did not send it still gets that size.
          if (!isSartla && !String(line.size ?? '').trim() && productOptions.typeHasSizes(product.type)) {
            const onlySize = productOptions.onlySizeOf(product);
            if (onlySize) line.size = onlySize;
          }
          // Boucle and pendantif have no size; their stock lives under "One size".
          // Finished sartlas are counted per size and bracelet count ("5.4 x5").
          const baseSizeKey = normalizeStockSize(line.size)
            || (productOptions.typeHasSizes(product.type) ? '' : normalizeStockSize(productOptions.ONE_SIZE));
          const sizeKey = isSartla
            ? normalizeStockSize(Sartla.stockSize(line.size, line.braceletCount))
            : baseSizeKey;
          if (productVariants.length && !sizeKey) {
            const error = new Error(`Choose a size for ${product.name} so its exact stock can be checked`);
            error.statusCode = 400;
            error.code = 'SIZE_REQUIRED';
            throw error;
          }

          // FR and FRN stay with the product's own stock; any other clasp of a
          // collier or gourmette is looked up by its own size rows.
          const claspKey = productOptions.stockClaspFor(product.type, line.clasp);
          const sizeCandidates = productVariants.filter(variant => variant.sizeKey === sizeKey && (variant.clasp || '') === claspKey && (variant.width || '') === (line.width || ''));
          // A customer-level route is authoritative for every printable item in
          // their orders. Otherwise the product classification chooses the queue.
          const preferredMethod = forcedProductionMethod
            || (['wax', 'resin'].includes(product.printMethod) ? product.printMethod : null);
          let selectedVariant = preferredMethod
            ? sizeCandidates.find(variant => variant.printMethod === preferredMethod)
            : null;
          // Once a product (or customer) has an explicit route, never borrow
          // finished stock from the opposite material. A Wax-only product with
          // no Wax stock becomes Wax print work, and the same applies to Resin.
          if (!selectedVariant && sizeCandidates.length && !preferredMethod) {
            selectedVariant = [...sizeCandidates].sort((left, right) => {
              const leftAvailable = Math.max(left.onHandQuantity - left.reservedQuantity, 0);
              const rightAvailable = Math.max(right.onHandQuantity - right.reservedQuantity, 0);
              return rightAvailable - leftAvailable || left.printMethod.localeCompare(right.printMethod);
            })[0];
          }

          // Sheet-backed products use exact reference + size + Wax/Resin stock.
          // Older manual products keep their scalar-stock fallback until linked.
          // A sartla's single stock number cannot say which count it holds, so
          // only its counted stock ("5.4 x5") is used.
          // A sartla is never stock only: what the shelf lacks is made from bracelets.
          const policy = isSartla && product.fulfillmentPolicy === 'stock_only'
            ? 'stock_then_print'
            : (product.fulfillmentPolicy || 'stock_then_print');
          let available = selectedVariant
            ? Math.max(selectedVariant.onHandQuantity - selectedVariant.reservedQuantity, 0)
            : (productVariants.length || isSartla || claspKey || line.width ? 0 : (Number.isFinite(product.stock) ? product.stock : 0));
          let stockQuantity = policy === 'print_on_demand' ? 0 : Math.min(available, quantity);
          let printQuantity = quantity - stockQuantity;

          if (policy === 'stock_only' && printQuantity > 0) {
            const error = new Error(`${product.name} has only ${available} unit(s) available`);
            error.statusCode = 409;
            error.code = 'INSUFFICIENT_STOCK';
            throw error;
          }

          // Reserve atomically. If the shelf holds less than we read (another
          // order got there first), take what is left and print the rest rather
          // than refusing the whole order.
          const reserve = async (wanted) => {
            if (selectedVariant) {
              const reservedVariant = await StockVariant.findOneAndUpdate(
                {
                  _id: selectedVariant._id,
                  $expr: { $gte: [{ $subtract: ['$onHandQuantity', '$reservedQuantity'] }, wanted] }
                },
                { $inc: { reservedQuantity: wanted } },
                { new: true, session }
              );
              if (!reservedVariant) return false;
              await Product.updateMany(
                { _id: { $in: reservedVariant.productIds } },
                { $inc: { stock: -wanted, reservedStock: wanted } },
                { session }
              );
              selectedVariant.reservedQuantity = reservedVariant.reservedQuantity;
              return true;
            }
            const reservedProduct = await Product.findOneAndUpdate(
              { _id: productId, ...(isPart ? {} : { isActive: true }), stock: { $gte: wanted } },
              { $inc: { stock: -wanted, reservedStock: wanted } },
              { new: true, session }
            );
            if (!reservedProduct) return false;
            // The same product can appear on several lines of one order (two
            // sizes); the next line must see the stock this line just took.
            product.stock = reservedProduct.stock;
            product.reservedStock = reservedProduct.reservedStock;
            return true;
          };

          if (stockQuantity > 0 && !(await reserve(stockQuantity))) {
            const fresh = selectedVariant
              ? await StockVariant.findById(selectedVariant._id).session(session).lean()
              : await Product.findById(productId).select('stock').session(session).lean();
            const nowAvailable = selectedVariant
              ? Math.max(Number(fresh?.onHandQuantity || 0) - Number(fresh?.reservedQuantity || 0), 0)
              : Math.max(Number(fresh?.stock || 0), 0);
            if (selectedVariant && fresh) selectedVariant.reservedQuantity = Number(fresh.reservedQuantity || 0);
            if (!selectedVariant && fresh) product.stock = Number(fresh.stock || 0);
            const retryQuantity = Math.min(nowAvailable, quantity);
            if (policy === 'stock_only' && retryQuantity < quantity) {
              const error = new Error(`${product.name} has only ${nowAvailable} unit(s) available`);
              error.statusCode = 409;
              error.code = 'INSUFFICIENT_STOCK';
              throw error;
            }
            if (retryQuantity > 0 && !(await reserve(retryQuantity))) {
              const error = new Error(`Stock for ${product.name} changed while this order was being placed. Please try again.`);
              error.statusCode = 409;
              error.code = 'STOCK_CHANGED';
              throw error;
            }
            stockQuantity = retryQuantity;
            printQuantity = quantity - retryQuantity;
            available = nowAvailable;
          }

          // Sartlas the shelf cannot cover are made from their bracelets: each
          // bracelet becomes its own line and takes bracelet stock, and what
          // that stock lacks goes to printing.
          let assembleQuantity = 0;
          if (isSartla && printQuantity > 0) {
            assembleQuantity = printQuantity;
            printQuantity = 0;
            const partOfName = `${product.serialNumber || product.name} (${Sartla.label(line.braceletCount)})`;
            for (const bracelet of Sartla.braceletsNeeded(sartlaSet, assembleQuantity)) {
              lines.push({
                productId: bracelet.productId,
                quantity: bracelet.quantity,
                size: line.size,
                partOfItemId: line._id,
                partOfName
              });
            }
          }

          allocationByItem[itemIndex] = {
            stockQuantity,
            printQuantity,
            assembleQuantity,
            inventoryVariantId: selectedVariant?._id || null,
            productionMethod: selectedVariant?.printMethod || preferredMethod || (printQuantity > 0 ? 'undecided' : 'none'),
            stockBefore: available,
            stockAfter: available - stockQuantity
          };
        }

        let totalAmount = 0;
        const orderItems = lines.map((line, itemIndex) => {
          const product = productById.get(line.productId);
          const quantity = line.quantity;
          const allocation = allocationByItem[itemIndex];
          const isPart = Boolean(line.partOfItemId);
          const isSartla = !isPart && Sartla.isSartlaType(product.type);
          // A sartla's bracelets are paid for in the sartla's price.
          const price = isPart ? 0 : (isSartla ? Sartla.priceFor(product, line.braceletCount) : (product.price || 0));
          totalAmount += price * quantity;
          return {
            ...(line._id ? { _id: line._id } : {}),
            productId: product._id,
            inventoryVariantId: allocation.inventoryVariantId,
            quantity,
            stockQuantity: allocation.stockQuantity,
            printQuantity: allocation.printQuantity,
            assembleQuantity: allocation.assembleQuantity,
            productionMethod: allocation.productionMethod,
            fulfillmentStatus: 'awaiting_validation',
            price,
            weight: isPart ? 0 : (product.weight || 0),
            name: product.name,
            size: line.size,
            clasp: line.clasp,
            ...(line.width ? { width: line.width } : {}),
            ...(isSartla ? { braceletCount: line.braceletCount } : {}),
            ...(isPart ? { partOfItemId: line.partOfItemId, partOfName: line.partOfName } : {})
          };
        });

        const hasReservedStock = allocationByItem.some(allocation => allocation.stockQuantity > 0);
        const createdOrders = await Order.create([{
          orderNumber,
          submissionKey,
          userId: req.user.id,
          catalogId,
          items: orderItems,
          totalAmount,
          notes,
          inventoryState: hasReservedStock ? 'reserved' : 'not_required',
          inventoryReservedAt: hasReservedStock ? new Date() : null,
          fulfillmentState: 'blocked',
          validationStatus: 'pending'
        }], { session });
        order = createdOrders[0];

        const movements = allocationByItem
          .map((allocation, itemIndex) => ({ allocation, item: lines[itemIndex] }))
          .filter(({ allocation }) => allocation.stockQuantity > 0)
          .map(({ allocation, item }) => {
          const quantity = allocation.stockQuantity;
          return {
            productId: item.productId,
            orderId: order._id,
            actorId: req.user.id,
            type: 'order_reserved',
            quantity: -quantity,
            stockBefore: allocation.stockBefore,
            stockAfter: allocation.stockAfter,
            notes: `Size ${item.size || '-'} reserved for order #${String(order._id).slice(-6).toUpperCase()}`
          };
        });
        if (movements.length) await InventoryMovement.create(movements, { session });

        const validationAssignee = await findTeamAssignee('customer_service', session);
        const now = new Date();
        const validationCases = await WorkflowCase.create([{
          orderId: order._id,
          customerId: req.user.id,
          requestType: 'order_validation',
          requestedName: `Validate order ${order.orderNumber}`,
          quantity: order.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0),
          status: 'awaiting_validation',
          assignedTeam: 'customer_service',
          assignedTo: validationAssignee?._id || null,
          assignedAt: validationAssignee ? now : null,
          stageQueuedAt: now,
          taskKind: 'order',
          priority: 'normal',
          targetMinutes: targetMinutesForTeam('customer_service'),
          requirements: 'Confirm customer, product reference, size, quantity and Wax/Resin route before production starts.',
          productionMethod: 'undecided',
          customerApproval: 'not_required',
          createdBy: req.user.id,
          history: [{ actorId: req.user.id, action: 'order_submitted_for_validation', toStatus: 'awaiting_validation', note: `Order ${order.orderNumber} is waiting for Customer Service` }]
        }], { session });
        order.validationCaseId = validationCases[0]._id;
        order.workflowCaseIds.push(validationCases[0]._id);
        await order.save({ session });
      });
    } finally {
      await session.endSession();
    }

    // The customer waits only for the saved order. The wishlist, alerts and
    // pushes follow once the answer has gone out (see afterAnswer).
    // Ordered products go to the customer's wishlist (never twice). A sartla's
    // internal bracelet lines are not products the customer chose.
    const addOrderedToWishlist = async () => {
      try {
        const orderedIds = [...new Set(order.items.filter(item => !item.partOfItemId).map(item => String(item.productId)))];
        if (orderedIds.length) {
          await Wishlist.bulkWrite(orderedIds.map(productId => ({
            updateOne: {
              filter: { userId: req.user.id, productId },
              update: { $setOnInsert: { userId: req.user.id, productId, createdAt: new Date() } },
              upsert: true
            }
          })), { ordered: false });
        }
      } catch (err) {
        console.error('⚠️  Failed to add ordered products to wishlist:', err);
      }
    };

    // Populate order with necessary fields
    let query = Order.findById(order._id)
      .populate('catalogId', 'name description')
      .populate('items.productId', 'name imageUrl size serialNumber weight showWeight type');
    if (mongoose.Types.ObjectId.isValid(order.userId)) {
      query = query.populate('userId', 'name email phone');
    }
    const [populatedOrder] = await Promise.all([query, addOrderedToWishlist()]);

    // Ensure size is properly set in the response
    const orderWithSizes = {
      ...populatedOrder.toObject(),
      items: populatedOrder.items.map(item => ({
        ...item.toObject(),
        // Ensure size comes from the order item first, then from the product
        size: item.size || (item.productId?.size || '')
      }))
    };

    afterAnswer(res, async () => {
      const assignedCases = await WorkflowCase.find({ _id: { $in: order.workflowCaseIds || [] }, assignedTo: { $ne: null } });
      await Promise.all(assignedCases.map(workflowCase => safelyNotify(() => notifyCaseAssignment(req.app, workflowCase))));

      // 🔔 Send push notification to user on order creation
      try {
        await sendPushToUser(
          User,
          req.user.id,
          '📦 Order Received',
          `Your order #${order._id.toString().slice(-6).toUpperCase()} has been created`,
          {
            type: 'order',
            orderId: order._id.toString(),
            status: 'pending',
            timestamp: new Date().toISOString()
          }
        );
      } catch (err) {
        console.error('⚠️  Failed to send order creation push:', err);
      }

      // Notify all admins about the new order
      try {
        const admins = await User.find({
          $or: [{ isAdmin: true }, { role: 'admin' }],
          isActive: { $ne: false }
        }).select('_id name email expoPushTokens');
        const io = req.app.get('io');
        const socketsByUser = req.app.get('socketsByUser');

        await Promise.all(admins.map(async admin => {
          const title = 'New order received';
          const body = `${req.user.name || req.user.email} placed a new order (#${order._id})`;
          // persist notification for admin
          const notif = await Notification.create({
            user: admin._id,
            title,
            body,
            type: 'new_order',
            data: { orderId: order._id }
          });

          // emit to connected admin sockets if any
          if (io && socketsByUser) {
            const userSockets = socketsByUser.get(String(admin._id));
            if (userSockets) {
              for (const sid of userSockets) {
                io.to(sid).emit('notification', {
                  id: notif._id,
                  title: notif.title,
                  body: notif.body,
                  data: notif.data,
                  createdAt: notif.createdAt
                });
              }
            } else {
              // helpful debug log when no connected sockets for this admin
              console.log(`No connected sockets for admin ${admin._id} — notification saved to DB`);
            }
          }

          // 🔔 Send push notification to admin
          try {
            if (admin.expoPushTokens?.length > 0) {
              await sendPushToUser(
                User,
                admin._id,
                '🆕 New Order',
                `Order #${order._id.toString().slice(-6).toUpperCase()} from ${req.user.name || req.user.email}`,
                {
                  type: 'order',
                  orderId: order._id.toString(),
                  action: 'new_order'
                }
              );
            }
          } catch (err) {
            console.error(`⚠️  Failed to send push to admin ${admin.email}:`, err);
          }
        }));
      } catch (err) {
        console.error('Error notifying admins about new order:', err);
      }
    });

    res.status(201).json(withoutSartlaParts(orderWithSizes));
  } catch (error) {
    if (error?.code === 11000) {
      const submissionKey = String(req.get('Idempotency-Key') || req.body.submissionKey || '').trim().slice(0, 160);
      const existingOrder = submissionKey
        ? await Order.findOne({ userId: req.user.id, submissionKey })
          .populate('catalogId', 'name description')
          .populate('items.productId', 'name imageUrl size serialNumber weight showWeight type')
        : null;
      if (existingOrder) return res.status(200).json(withoutSartlaParts(existingOrder));
    }
    console.error('Error creating order:', error);
    res.status(error.statusCode || 500).json({
      message: error.message || 'Server error',
      code: error.code
    });
  }
});

// POST /:id/confirm-legacy-workflow - route an order made by the older mobile
// backend without creating another set of stock or print tasks.
router.post('/:id/confirm-legacy-workflow', operationsAuth, async (req, res) => {
  if (!canValidateOrders(req.user)) {
    return res.status(403).json({ message: 'Only Customer Service or the boss can confirm an older order' });
  }
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ message: 'Invalid order ID' });
  }

  const routes = Array.isArray(req.body.items) ? req.body.items : [];
  const routeByItem = new Map(routes.map(item => [String(item.itemId || ''), String(item.productionMethod || '')]));
  const session = await mongoose.startSession();
  let confirmedOrder;
  const reassignedCases = [];
  const newStockCases = [];
  try {
    await session.withTransaction(async () => {
      reassignedCases.length = 0;
      newStockCases.length = 0;
      const order = await Order.findById(req.params.id).session(session);
      if (!order) {
        const error = new Error('Order not found');
        error.statusCode = 404;
        throw error;
      }
      if (order.validationCaseId || order.validatedAt) {
        const error = new Error('This order already uses the Customer Service validation workflow');
        error.statusCode = 409;
        throw error;
      }
      if (!['pending', 'confirmed'].includes(order.status)) {
        const error = new Error('Only an open order can be routed to printing');
        error.statusCode = 409;
        throw error;
      }

      const printItems = order.items.filter(item => Number(item.printQuantity || 0) > 0);
      if (!printItems.length || routes.length !== printItems.length || routeByItem.size !== printItems.length) {
        const error = new Error('Choose Wax or Resin for every printable item in this order');
        error.statusCode = 400;
        throw error;
      }
      const customer = await User.findById(order.userId).select('forcedProductionMethod').session(session);
      if (!customer) {
        const error = new Error('Confirm the customer account before routing this order');
        error.statusCode = 409;
        throw error;
      }
      const products = await Product.find({ _id: { $in: order.items.map(item => item.productId) } })
        .select('_id serialNumber').session(session);
      const productById = new Map(products.map(product => [String(product._id), product]));
      for (const item of order.items) {
        const product = productById.get(String(item.productId));
        const quantity = Number(item.quantity);
        const stockQuantity = Number(item.stockQuantity);
        const printQuantity = Number(item.printQuantity);
        if (!product || !String(product.serialNumber || '').trim()) {
          const error = new Error(`${item.name} needs a valid product reference before confirmation`);
          error.statusCode = 409;
          throw error;
        }
        if (!Number.isSafeInteger(quantity) || quantity < 1
          || !Number.isSafeInteger(stockQuantity) || stockQuantity < 0
          || !Number.isSafeInteger(printQuantity) || printQuantity < 0
          || stockQuantity + printQuantity + Number(item.assembleQuantity || 0) !== quantity) {
          const error = new Error(`Review the stock and print quantities for ${product.serialNumber}`);
          error.statusCode = 409;
          throw error;
        }
      }
      const forcedMethod = ['wax', 'resin'].includes(customer.forcedProductionMethod)
        ? customer.forcedProductionMethod : null;
      const now = new Date();
      const auditRoutes = [];

      for (const item of printItems) {
        const method = routeByItem.get(String(item._id));
        if (!['wax', 'resin'].includes(method)) {
          const error = new Error(`Choose Wax or Resin for ${item.name}, size ${item.size || '-'}`);
          error.statusCode = 400;
          throw error;
        }
        if (forcedMethod && method !== forcedMethod) {
          const error = new Error(`This customer account requires ${forcedMethod} printing`);
          error.statusCode = 409;
          throw error;
        }

        const workflowCase = await WorkflowCase.findOne({
          _id: item.workflowCaseId,
          orderId: order._id,
          orderItemId: item._id
        }).session(session);
        if (!workflowCase || workflowCase.status !== 'boss_review'
          || workflowCase.requestType !== 'model_file_missing'
          || workflowCase.isBlocked) {
          const error = new Error(`The print task for ${item.name}, size ${item.size || '-'} has changed. Review it before routing.`);
          error.statusCode = 409;
          throw error;
        }

        const team = teamForStatus('ready_to_print', method);
        const assignee = await findTeamAssignee(team, session);
        if (!assignee) {
          const error = new Error(`No active ${method} printing employee is available`);
          error.statusCode = 409;
          throw error;
        }
        const previousAssignee = workflowCase.assignedTo;
        const previousStartedAt = workflowCase.startedAt;
        workflowCase.status = 'ready_to_print';
        workflowCase.requestType = 'print_required';
        workflowCase.productionMethod = method;
        workflowCase.assignedTeam = team;
        workflowCase.assignedTo = assignee._id;
        workflowCase.assignedAt = now;
        workflowCase.startedAt = null;
        workflowCase.completedAt = null;
        workflowCase.stageQueuedAt = now;
        workflowCase.targetMinutes = targetMinutesForTeam(team);
        workflowCase.requirements = `Print ${item.printQuantity} unit(s), size ${item.size || '-'}, for this order using the manufacturer application. If the 3D file is unavailable, mark this task Blocked and give the reason.`;
        workflowCase.history.push({
          actorId: req.user.id,
          action: 'legacy_order_routed',
          fromStatus: 'boss_review',
          toStatus: 'ready_to_print',
          note: `Customer Service confirmed ${method} for ${item.name}, size ${item.size || '-'}`,
          workMinutes: previousStartedAt
            ? Math.max(Math.round((now - previousStartedAt) / 60000), 0)
            : null
        });
        await workflowCase.save({ session });
        item.productionMethod = method;
        item.fulfillmentStatus = 'production';
        auditRoutes.push({ itemId: String(item._id), caseId: String(workflowCase._id), method });
        reassignedCases.push({ workflowCase, previousAssignee });
      }

      let stockAssignee = null;
      for (const item of order.items) {
        if (Number(item.stockQuantity || 0) <= 0) continue;
        const existingStockCase = await WorkflowCase.findOne({
          orderId: order._id,
          orderItemId: item._id,
          requestType: 'stock_pick'
        }).session(session);
        if (existingStockCase) continue;
        if (!stockAssignee) stockAssignee = await findTeamAssignee('stock', session);
        if (!stockAssignee) {
          const error = new Error('No active stock employee is available to verify this order');
          error.statusCode = 409;
          throw error;
        }
        const stockPlan = planStockTask(item);
        const cases = await WorkflowCase.create([{
          orderId: order._id,
          orderItemId: item._id,
          customerId: order.userId,
          productId: item.productId,
          requestType: 'stock_pick',
          requestedName: item.name,
          quantity: stockPlan.quantity,
          status: 'stock_picking',
          assignedTeam: 'stock',
          assignedTo: stockAssignee._id,
          assignedAt: now,
          stageQueuedAt: now,
          taskKind: 'order',
          targetMinutes: targetMinutesForTeam('stock'),
          requirements: stockPlan.requirements,
          productionMethod: ['wax', 'resin'].includes(item.productionMethod) ? item.productionMethod : 'undecided',
          customerApproval: 'not_required',
          createdBy: req.user.id,
          history: [{ actorId: req.user.id, action: 'legacy_stock_check_created', toStatus: 'stock_picking', note: 'Existing order confirmed without changing stock quantities' }]
        }], { session });
        order.workflowCaseIds.push(cases[0]._id);
        newStockCases.push(cases[0]);
      }

      order.validationStatus = 'approved';
      order.validatedBy = req.user.id;
      order.validatedAt = now;
      order.validationNote = String(req.body.note || 'Older order confirmed by Customer Service').slice(0, 1000);
      if (order.status === 'pending') order.status = 'confirmed';
      order.fulfillmentState = 'in_progress';
      await order.save({ session });
      await AuditLog.create([{
        category: 'workflow',
        action: 'legacy_order_confirmed',
        actorId: req.user.id,
        entityType: 'Order',
        entityId: String(order._id),
        orderId: String(order._id),
        details: { routes: auditRoutes, stockCheckTasksCreated: newStockCases.length, stockChecksAutomaticallySkipped: order.items.filter(item => Number(item.stockQuantity || 0) === 0).length, stockChanged: false }
      }], { session });
      confirmedOrder = order;
    });

    await Promise.all(reassignedCases.flatMap(({ workflowCase, previousAssignee }) => [
      previousAssignee ? safelyNotify(() => notifyTaskRemoved(req.app, previousAssignee, workflowCase)) : Promise.resolve(),
      safelyNotify(() => notifyCaseAssignment(req.app, workflowCase))
    ]));
    await Promise.all(newStockCases.map(workflowCase => safelyNotify(() => notifyCaseAssignment(req.app, workflowCase))));
    res.json(confirmedOrder);
  } catch (error) {
    console.error('Error confirming older order workflow:', error);
    res.status(error.statusCode || 500).json({ message: error.message || 'Failed to confirm older order workflow' });
  } finally {
    await session.endSession();
  }
});

// Gives a confirmed order the stock and printing tasks its lines are missing.
// Lines that already have a task are left alone, so it is safe to run twice.
const repairMissingTasks = async (orderId, actorId, app) => {
  const session = await mongoose.startSession();
  let createdCases = [];
  let checkedLines = 0;
  try {
    await session.withTransaction(async () => {
      createdCases = [];
      const order = await Order.findById(orderId).session(session);
      if (!order) {
        const error = new Error('Order not found');
        error.statusCode = 404;
        throw error;
      }
      if (order.validationStatus !== 'approved' || ['cancelled', 'shipped', 'delivered'].includes(order.status)) {
        const error = new Error('Only a confirmed, open order can get missing tasks');
        error.statusCode = 409;
        throw error;
      }
      const existing = await WorkflowCase.find({
        orderId: order._id,
        requestType: { $in: ['stock_pick', 'print_required'] }
      }).select('orderItemId requestType').session(session).lean();
      const hasTask = (item, type) => existing.some(task => String(task.orderItemId) === String(item._id) && task.requestType === type);
      // A line is missing work when it needs stock picking or printing and has no such task.
      // The order is approved, so every line needs its work, whatever state the line says.
      const missing = order.items.filter(item => (Number(item.stockQuantity || 0) > 0 && !hasTask(item, 'stock_pick'))
        || (Number(item.printQuantity || 0) > 0 && !hasTask(item, 'print_required')));
      checkedLines = order.items.length;
      if (!missing.length) return;

      const products = await Product.find({ _id: { $in: order.items.map(item => item.productId) } }).session(session);
      const productById = new Map(products.map(product => [String(product._id), product]));
      // createFulfillmentCases makes both kinds for a line, so skip the kind that already exists.
      const customer = await User.findById(order.userId).select('forcedProductionMethod').session(session).lean();
      for (const item of missing) {
        if (Number(item.printQuantity || 0) > 0 && !['wax', 'resin'].includes(item.productionMethod)) {
          const forced = ['wax', 'resin'].includes(customer?.forcedProductionMethod) ? customer.forcedProductionMethod : null;
          if (!forced) {
            const error = new Error(`Choose Wax or Resin for ${item.name}, size ${item.size || '-'} first`);
            error.statusCode = 409;
            throw error;
          }
          item.productionMethod = forced;
        }
        const needsStock = Number(item.stockQuantity || 0) > 0 && !hasTask(item, 'stock_pick');
        const needsPrint = Number(item.printQuantity || 0) > 0 && !hasTask(item, 'print_required');
        // Hide the half that already exists from the shared builder.
        const saved = { stock: item.stockQuantity, print: item.printQuantity };
        if (!needsStock) item.stockQuantity = 0;
        if (!needsPrint) item.printQuantity = 0;
        const made = await createFulfillmentCases(order, productById, actorId, session, [item]);
        item.stockQuantity = saved.stock;
        item.printQuantity = saved.print;
        createdCases.push(...made);
        item.fulfillmentStatus = Number(item.printQuantity || 0) > 0 ? 'production' : 'stock_reserved';
      }
      order.fulfillmentState = 'in_progress';
      await order.save({ session });
      await AuditLog.create([{
        category: 'workflow',
        action: 'missing_tasks_created',
        actorId: actorId,
        entityType: 'Order',
        entityId: String(order._id),
        orderId: String(order._id),
        details: { created: createdCases.length }
      }], { session });
    });
    await Promise.all(createdCases
      .filter(workflowCase => workflowCase.assignedTo)
      .map(workflowCase => safelyNotify(() => notifyCaseAssignment(app, workflowCase))));
    return { created: createdCases.length, checkedLines };
  } finally {
    await session.endSession();
  }
};

// POST /:id/create-missing-tasks - the boss can also run the repair by hand.
router.post('/:id/create-missing-tasks', operationsAuth, async (req, res) => {
  const manager = req.user?.isAdmin || req.user?.role === 'admin' || req.user?.workRole === 'boss';
  if (!manager) return res.status(403).json({ message: 'Only the boss can create missing tasks' });
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Invalid order ID' });
  try {
    res.json(await repairMissingTasks(req.params.id, req.user.id, req.app));
  } catch (error) {
    console.error('Error creating missing order tasks:', error);
    res.status(error.statusCode || 500).json({ message: error.message || 'Failed to create missing tasks' });
  }
});

// GET /:id/trail - Boss: every task of an order (even cancelled ones) and the
// audit lines saved for it, oldest first, to see what happened to the order.
router.get('/:id/trail', operationsAuth, async (req, res) => {
  const manager = req.user?.isAdmin || req.user?.role === 'admin' || req.user?.workRole === 'boss';
  if (!manager) return res.status(403).json({ message: 'Only the boss can see an order trail' });
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Invalid order ID' });
  try {
    const [tasks, audit] = await Promise.all([
      WorkflowCase.find({ orderId: req.params.id }).select('requestedName requestType status assignedTeam createdAt archivedAt').sort({ createdAt: 1 }).lean(),
      AuditLog.find({ orderId: String(req.params.id) }).sort({ createdAt: 1 }).limit(400).lean()
    ]);
    const nameById = new Map(tasks.map(task => [String(task._id), task.requestedName]));
    res.json({
      tasks: tasks.map(task => ({ id: String(task._id), name: task.requestedName, type: task.requestType, status: task.status, team: task.assignedTeam, createdAt: task.createdAt, archivedAt: task.archivedAt })),
      events: audit.map(entry => ({
        at: entry.createdAt,
        action: entry.action,
        task: nameById.get(String(entry.entityId)) || (entry.details?.requestedName || null),
        from: entry.details?.fromStatus || null,
        to: entry.details?.toStatus || null,
        by: entry.actorId ? String(entry.actorId) : null,
        note: entry.details?.note || null
      }))
    });
  } catch (error) {
    console.error('Error loading order trail:', error);
    res.status(500).json({ message: 'Failed to load the order trail' });
  }
});

// Safety net: a confirmed order must never sit without its work. Every few
// minutes, confirmed open orders whose lines have no stock/printing task get them.
// Reading every open order is about 2 MB, so that happens every 6 hours; the
// runs in between read the orders confirmed in the last day and those that failed.
const MISSING_TASK_SWEEP_MS = 5 * 60 * 1000;
const FULL_SWEEP_MS = 6 * 60 * 60 * 1000;
const RECENT_SWEEP_MS = 24 * 60 * 60 * 1000;
const sweepRetryIds = new Set();
let lastFullSweepAt = 0;
const sweepMissingTasks = async (app) => {
  const { TASK_VISIBILITY_CUTOFF } = require('../utils/workflowVisibility');
  const BATCH = 200;
  const base = {
    validationStatus: 'approved',
    validationCaseId: { $ne: null },
    validatedAt: { $gt: TASK_VISIBILITY_CUTOFF, $lt: new Date(Date.now() - 2 * 60 * 1000) },
    status: { $in: ['confirmed', 'picking'] },
    operationsArchivedAt: null
  };
  const startedAt = Date.now();
  const full = startedAt - lastFullSweepAt >= FULL_SWEEP_MS;
  if (!full) base.$or = [{ validatedAt: { $gt: new Date(startedAt - RECENT_SWEEP_MS) } }, { _id: { $in: [...sweepRetryIds] } }];
  let created = 0;
  let checked = 0;
  let lastId = null;
  // Walk every candidate in _id order, a batch at a time, so no order is left unchecked.
  for (;;) {
    const orders = await Order.find(lastId ? { ...base, _id: { $gt: lastId } } : base)
      .sort({ _id: 1 }).limit(BATCH)
      .select('_id validatedBy items.stockQuantity items.printQuantity items._id').lean();
    if (!orders.length) break;
    lastId = orders[orders.length - 1]._id;
    checked += orders.length;
    const tasks = await WorkflowCase.find({
      orderId: { $in: orders.map(order => order._id) },
      requestType: { $in: ['stock_pick', 'print_required'] }
    }).select('orderId orderItemId requestType').lean();
    const taskKeys = new Set(tasks.map(task => `${task.orderId}:${task.orderItemId}:${task.requestType}`));
    for (const order of orders) {
      const complete = order.items.every(item => (Number(item.stockQuantity || 0) <= 0 || taskKeys.has(`${order._id}:${item._id}:stock_pick`))
        && (Number(item.printQuantity || 0) <= 0 || taskKeys.has(`${order._id}:${item._id}:print_required`)));
      if (complete) {
        sweepRetryIds.delete(String(order._id));
        continue;
      }
      sweepRetryIds.add(String(order._id));
      try {
        const result = await repairMissingTasks(order._id, order.validatedBy || 'system', app);
        created += result.created;
        if (result.created) console.log(`🔧 Created ${result.created} missing task(s) for confirmed order ${order._id}`);
      } catch (error) {
        console.error(`❌ Could not create missing tasks for order ${order._id}:`, error.message);
      }
    }
    if (orders.length < BATCH) break;
  }
  if (full) lastFullSweepAt = startedAt;
  console.log(`🔧 Missing-task check: ${checked} confirmed order(s) looked at, ${created} task(s) created`);
  return created;
};
router.startMissingTaskSweep = (app) => {
  const run = () => sweepMissingTasks(app).catch(error => console.error('❌ Missing-task sweep failed:', error));
  setTimeout(run, 60 * 1000).unref?.();
  setInterval(run, MISSING_TASK_SWEEP_MS).unref?.();
};
router.sweepMissingTasks = sweepMissingTasks;

// Confirms one pending order for Customer Service and creates its stock and printing tasks.
// Throws an error with statusCode when the order cannot be confirmed.
const validateOrderCore = async ({ orderId, user, body }) => {
  // Customer Service can say which wax employee gets the wax products of this order.
  const waxEmployeeId = body?.waxEmployeeId ? String(body.waxEmployeeId) : null;
  if (waxEmployeeId && !mongoose.Types.ObjectId.isValid(waxEmployeeId)) {
    throw Object.assign(new Error('Invalid wax employee'), { statusCode: 400 });
  }
  const session = await mongoose.startSession();
  let approvedOrder;
  let fulfillmentCases = [];
  try {
    await session.withTransaction(async () => {
      const order = await Order.findById(orderId).session(session);
      if (!order) {
        const error = new Error('Order not found');
        error.statusCode = 404;
        throw error;
      }
      if (order.validationStatus !== 'pending') {
        const error = new Error(order.validationStatus === 'approved' ? 'This order is already validated' : 'This order cannot be validated');
        error.statusCode = 409;
        throw error;
      }

      const validationCase = await WorkflowCase.findById(order.validationCaseId).session(session);
      if (!validationCase || validationCase.status !== 'awaiting_validation') {
        const error = new Error('The Customer Service validation task is missing or already closed');
        error.statusCode = 409;
        throw error;
      }
      const manager = user?.isAdmin || user?.role === 'admin' || user?.workRole === 'boss';
      if (!manager && String(validationCase.assignedTo || '') !== String(user.id)) {
        const error = new Error('This validation is assigned to another Customer Service employee');
        error.statusCode = 403;
        throw error;
      }
      const customer = mongoose.Types.ObjectId.isValid(String(order.userId))
        ? await User.findById(order.userId).select('forcedProductionMethod').session(session).lean()
        : null;
      if (!customer) {
        const error = new Error('Confirm the customer account before approving this order');
        error.statusCode = 409;
        throw error;
      }

      const productIds = [...new Set(order.items.map(item => String(item.productId)))];
      const products = await Product.find({ _id: { $in: productIds } }).session(session);
      const productById = new Map(products.map(product => [String(product._id), product]));
      const bulkMethod = ['wax', 'resin'].includes(body.productionMethod) ? body.productionMethod : '';
      const submittedRoutes = new Map((Array.isArray(body.items) ? body.items : [])
        .map(item => [String(item.itemId || ''), String(item.productionMethod || '')]));

      // Customer Service may confirm references one at a time. Only items still
      // waiting are confirmed; `itemIds` narrows that to the ones sent.
      const waitingItems = order.items.filter(item => item.fulfillmentStatus === 'awaiting_validation');
      const pendingItems = waitingItems.length ? waitingItems : order.items;
      const requestedIds = Array.isArray(body.itemIds) ? new Set(body.itemIds.map(String)) : null;
      const confirmItems = requestedIds ? pendingItems.filter(item => requestedIds.has(String(item._id))) : pendingItems;
      if (!confirmItems.length) {
        const error = new Error('These items are already confirmed');
        error.statusCode = 409;
        throw error;
      }

      // Customer Service may drop the printing part of a line ("Don't print"): the pieces
      // from stock stay, the quantity and the total go down, and a line with
      // nothing in stock is removed. Nothing is printing yet, so nothing else changes.
      const skipPrintIds = new Set((Array.isArray(body.skipPrintItemIds) ? body.skipPrintItemIds : []).map(String));
      const droppedPrint = [];
      if (skipPrintIds.size) {
        for (const item of confirmItems) {
          if (!skipPrintIds.has(String(item._id))) continue;
          const removed = Number(item.printQuantity || 0);
          if (removed <= 0) {
            const error = new Error(`${item.name} has nothing to print`);
            error.statusCode = 409;
            throw error;
          }
          if (item.braceletCount || Number(item.assembleQuantity || 0) > 0 || item.partOfItemId) {
            const error = new Error(`${item.name}: the printing part of a sartla cannot be dropped here`);
            error.statusCode = 409;
            throw error;
          }
          droppedPrint.push({ item, removed, serial: productById.get(String(item.productId))?.serialNumber || item.name, size: item.size || '-' });
        }
        if (droppedPrint.length !== skipPrintIds.size) {
          const error = new Error('Some products to drop are not waiting for confirmation');
          error.statusCode = 409;
          throw error;
        }
        const removedLines = droppedPrint.filter(({ item, removed }) => Number(item.quantity) - removed <= 0).length;
        if (removedLines >= order.items.length) {
          const error = new Error('Nothing in this order is in stock. Cancel the order instead of dropping every product.');
          error.statusCode = 409;
          throw error;
        }
        for (const { item, removed } of droppedPrint) {
          order.totalAmount = Math.max(Number(order.totalAmount || 0) - Number(item.price || 0) * removed, 0);
          item.quantity = Number(item.quantity) - removed;
          item.printQuantity = 0;
          if (item.quantity <= 0) {
            order.items.splice(order.items.indexOf(item), 1);
            confirmItems.splice(confirmItems.indexOf(item), 1);
          }
        }
        if (typeof order.markModified === 'function') order.markModified('items');
      }

      for (const item of confirmItems) {
        const product = productById.get(String(item.productId));
        if (!product || !String(product.serialNumber || '').trim()) {
          const error = new Error(`${item.name} needs a valid product reference before approval`);
          error.statusCode = 409;
          throw error;
        }
        if (!Number.isSafeInteger(Number(item.quantity)) || Number(item.quantity) < 1) {
          const error = new Error(`${product.name} needs a valid quantity`);
          error.statusCode = 409;
          throw error;
        }
        if (item.printQuantity > 0) {
          const forcedMethod = ['wax', 'resin'].includes(customer.forcedProductionMethod)
            ? customer.forcedProductionMethod
            : null;
          const chosenMethod = forcedMethod || submittedRoutes.get(String(item._id)) || bulkMethod || item.productionMethod;
          if (!['wax', 'resin'].includes(chosenMethod)) {
            const error = new Error(`Choose Wax or Resin for ${product.serialNumber}, size ${item.size || '-'}`);
            error.statusCode = 409;
            throw error;
          }
          item.productionMethod = chosenMethod;
        } else {
          // Stock-only lines: the route is optional and only used if the stock
          // team cannot find the units and sends them to printing.
          const forcedMethod = ['wax', 'resin'].includes(customer.forcedProductionMethod)
            ? customer.forcedProductionMethod
            : null;
          const chosenMethod = forcedMethod || submittedRoutes.get(String(item._id)) || bulkMethod;
          if (['wax', 'resin'].includes(chosenMethod)) item.productionMethod = chosenMethod;
        }
        item.fulfillmentStatus = item.printQuantity > 0 ? 'production' : 'stock_reserved';
      }

      // Wax or Resin is known now: take what the shelf holds of that material
      // before anything is sent to printing.
      const fromChosenStock = await takeChosenMethodStock({ order, items: confirmItems, productById, actorId: user.id, session });
      for (const { item } of fromChosenStock) item.fulfillmentStatus = item.printQuantity > 0 ? 'production' : 'stock_reserved';

      fulfillmentCases = await createFulfillmentCases(order, productById, user.id, session, confirmItems, waxEmployeeId);
      // Units of the other material: the stock employee is told which ones to take.
      for (const { item, method, otherMaterial } of fromChosenStock) {
        if (!otherMaterial) continue;
        const stockCase = fulfillmentCases.find(c => c.requestType === 'stock_pick' && String(c.orderItemId) === String(item._id));
        if (!stockCase) continue;
        const requirements = `${stockCase.requirements || ''} Take ${method.toUpperCase()} units: no ${item.productionMethod} in stock.`.trim();
        stockCase.requirements = requirements;
        await WorkflowCase.updateOne({ _id: stockCase._id }, { $set: { requirements } }, { session });
      }
      const now = new Date();
      if (!validationCase.startedAt) validationCase.startedAt = now;
      if (fromChosenStock.length) {
        validationCase.history.push({
          actorId: user.id,
          action: 'stock_found_at_validation',
          fromStatus: 'awaiting_validation',
          toStatus: 'awaiting_validation',
          note: `Taken from stock instead of printing: ${fromChosenStock.map(({ serial, item, taken, method, otherMaterial }) => `${serial} size ${item.size || '-'} x${taken} (${method}${otherMaterial ? ', other material' : ''})`).join(', ')}`.slice(0, 1000)
        });
      }
      if (droppedPrint.length) {
        validationCase.history.push({
          actorId: user.id,
          action: 'print_dropped',
          fromStatus: 'awaiting_validation',
          toStatus: 'awaiting_validation',
          note: `Customer Service did not send to print: ${droppedPrint.map(({ serial, size, removed }) => `${serial} size ${size} x${removed}`).join(', ')}. Order quantity and total lowered.`.slice(0, 1000)
        });
      }
      const stillWaiting = order.items.filter(item => item.fulfillmentStatus === 'awaiting_validation');
      if (stillWaiting.length) {
        // Part of the order is confirmed: its items move on now, the rest stay
        // with Customer Service on the same validation task.
        validationCase.history.push({
          actorId: user.id,
          action: 'items_validated',
          fromStatus: 'awaiting_validation',
          toStatus: 'awaiting_validation',
          note: `Confirmed ${confirmItems.map(item => `${productById.get(String(item.productId))?.serialNumber || item.name} size ${item.size || '-'}`).join(', ')}. ${stillWaiting.length} item(s) still to confirm.`
        });
        await validationCase.save({ session });
        order.fulfillmentState = 'in_progress';
        await order.save({ session });
        approvedOrder = order;
        return;
      }
      validationCase.status = 'completed';
      validationCase.completedAt = now;
      validationCase.history.push({
        actorId: user.id,
        action: 'order_validated',
        fromStatus: 'awaiting_validation',
        toStatus: 'completed',
        note: String(body.note || 'Customer, references, sizes, quantities and production routes confirmed').slice(0, 1000),
        queueMinutes: Math.max(Math.round(((validationCase.startedAt || now) - (validationCase.stageQueuedAt || validationCase.createdAt)) / 60000), 0),
        workMinutes: validationCase.startedAt ? Math.max(Math.round((now - validationCase.startedAt) / 60000), 0) : null
      });
      await validationCase.save({ session });

      order.validationStatus = 'approved';
      order.validatedBy = user.id;
      order.validatedAt = now;
      order.validationNote = String(body.note || '').slice(0, 1000);
      order.status = 'confirmed';
      order.fulfillmentState = fulfillmentCases.length ? 'in_progress' : 'ready';
      await order.save({ session });
      approvedOrder = order;
    });
  } finally {
    await session.endSession();
  }
  return { approvedOrder, fulfillmentCases };
};

const notifyValidatedOrder = async (app, { approvedOrder, fulfillmentCases }) => {
  await Promise.all(fulfillmentCases
    .filter(workflowCase => workflowCase.assignedTo)
    .map(workflowCase => safelyNotify(() => notifyCaseAssignment(app, workflowCase))));
  if (approvedOrder.validationStatus === 'approved') await sendPushToUser(
    User,
    approvedOrder.userId,
    '✅ Order confirmed',
    `Order ${approvedOrder.orderNumber || approvedOrder._id} passed Customer Service validation`,
    { type: 'order', orderId: String(approvedOrder._id), status: 'confirmed' }
  ).catch(error => console.error('Order validation push failed:', error));
};

// POST /:id/validate - Customer Service approves an order before work starts.
router.post('/:id/validate', operationsAuth, async (req, res) => {
  if (!canValidateOrders(req.user)) {
    return res.status(403).json({ message: 'Only Customer Service or the boss can validate an order' });
  }
  try {
    const result = await validateOrderCore({ orderId: req.params.id, user: req.user, body: req.body });
    await result.approvedOrder.populate('items.productId', 'name imageUrl size serialNumber weight showWeight type');
    res.json(result.approvedOrder);
    // Notifications go after the answer so the button stays instant.
    notifyValidatedOrder(req.app, result).catch(error => console.error('Order validation notifications failed:', error));
  } catch (error) {
    console.error('Error validating order:', error);
    res.status(error.statusCode || 500).json({ message: error.message || 'Failed to validate order' });
  }
});

// POST /validate-many - confirm several pending orders at once, every product to one route.
// An order that cannot be confirmed is reported with its reason; the others still go through.
router.post('/validate-many', operationsAuth, async (req, res) => {
  if (!canValidateOrders(req.user)) {
    return res.status(403).json({ message: 'Only Customer Service or the boss can validate an order' });
  }
  const orderIds = [...new Set((Array.isArray(req.body.orderIds) ? req.body.orderIds : []).map(String))];
  if (!orderIds.length || orderIds.length > 100) return res.status(400).json({ message: 'Choose between 1 and 100 orders' });
  if (!['wax', 'resin'].includes(req.body.productionMethod)) return res.status(400).json({ message: 'Choose Wax or Resin' });
  const outcomes = await Promise.all(orderIds.map(async orderId => {
    try {
      if (!mongoose.Types.ObjectId.isValid(orderId)) throw Object.assign(new Error('Order not found'), { statusCode: 404 });
      const result = await validateOrderCore({ orderId, user: req.user, body: { productionMethod: req.body.productionMethod, note: req.body.note, waxEmployeeId: req.body.waxEmployeeId } });
      return { orderId, ok: true, result };
    } catch (error) {
      if (!error.statusCode) console.error('Error validating order:', error);
      return { orderId, ok: false, message: error.statusCode ? error.message : 'Failed to validate order' };
    }
  }));
  res.json({
    confirmed: outcomes.filter(item => item.ok).map(item => item.orderId),
    failed: outcomes.filter(item => !item.ok).map(({ orderId, message }) => ({ orderId, message }))
  });
  // Notifications go after the answer so the button stays instant.
  outcomes.filter(item => item.ok).forEach(item => notifyValidatedOrder(req.app, item.result).catch(error => console.error('Order validation notifications failed:', error)));
});

// GET / - List all orders (admin only)
router.get('/', operationsAuth, async (req, res) => {
  try {
    if (!canViewAllOrders(req.user)) {
      return res.status(403).json({ message: 'Only Customer Service, the boss, or an administrator can view full order history' });
    }
    const { status, userId, catalogId, page = 1, limit = 20 } = req.query;
    
    const filters = {};
    if (status) filters.status = status;
    if (userId) filters.userId = userId;
    if (catalogId) filters.catalogId = catalogId;

    const options = { 
      page: parseInt(page), 
      limit: parseInt(limit) 
    };

    let orders = await Order.findWithFilters(filters, options);
    
    // Ensure size is properly set in the response for each order
    orders = orders.map(order => ({
      ...order.toObject(),
      items: order.items.map(item => ({
        ...item.toObject(),
        // Ensure size comes from the order item first, then from the product
        size: item.size || (item.productId?.size || '')
      }))
    }));
    
    // Get total count for pagination
    const totalCount = await Order.countDocuments(filters);
    
    res.json({
      orders,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: totalCount,
        pages: Math.ceil(totalCount / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /my - Get user's own orders
router.get('/my', auth, async (req, res) => {
  try {
    const { status, limit } = req.query;
    
    const options = {};
    if (status) options.status = status;
    if (limit) options.limit = parseInt(limit);

    const orders = await Order.findByUser(req.user.id, options);
    // Orders that became ready before pickup codes existed get theirs now.
    const out = [];
    for (const order of orders) {
      const plain = typeof order.toObject === 'function' ? order.toObject() : order;
      if (plain.fulfillmentState === 'ready' && !plain.pickedUpAt && !plain.pickupCode) {
        plain.pickupCode = await ensurePickupCode(plain._id);
        order.pickupCode = plain.pickupCode;
      }
      out.push(plain);
    }
    const progress = await progressForOrders(WorkflowCase, orders);
    res.json(out.map(order => ({ ...withoutSartlaParts(order), progress: progress.get(String(order._id)) })));
  } catch (error) {
    console.error('Error fetching user orders:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /:id - Get order details
// GET /cancel-requests - customer cancel requests waiting for a decision,
// with how far each order already went in the workshop.
router.get('/cancel-requests', managerAuth, async (req, res) => {
  try {
    const orders = await Order.find({ 'cancelRequest.status': 'pending' })
      .sort({ 'cancelRequest.requestedAt': 1 })
      .select('orderNumber status items.quantity totalAmount cancelRequest createdAt userId')
      .lean();
    // userId can be a test-token string, so look customers up only by real ids.
    const customerIds = orders.map(order => order.userId).filter(id => mongoose.Types.ObjectId.isValid(id));
    const customers = new Map((customerIds.length ? await User.find({ _id: { $in: customerIds } }).select('name email phone').lean() : [])
      .map(user => [String(user._id), user]));
    const customerOf = order => {
      const user = customers.get(String(order.userId));
      return { name: user?.name || '', email: user?.email || String(order.userId || ''), phone: user?.phone || '' };
    };
    const tasks = orders.length ? await WorkflowCase.find({
      orderId: { $in: orders.map(order => order._id) },
      requestType: 'print_required',
      status: { $in: ['printing', 'quality_check', 'packing', 'completed'] }
    }).select('orderId').lean() : [];
    const printed = {};
    tasks.forEach(task => { printed[String(task.orderId)] = (printed[String(task.orderId)] || 0) + 1; });
    res.json(orders.map(order => ({
      id: order._id,
      orderNumber: order.orderNumber || '',
      status: order.status,
      pieces: (order.items || []).reduce((sum, item) => sum + Number(item.quantity || 0), 0),
      totalAmount: order.totalAmount,
      createdAt: order.createdAt,
      customer: customerOf(order),
      reason: order.cancelRequest?.reason || '',
      requestedAt: order.cancelRequest?.requestedAt || null,
      printedProducts: printed[String(order._id)] || 0
    })));
  } catch (error) {
    console.error('Error loading cancel requests:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/:id', auth, async (req, res) => {
  try {
    let query = Order.findById(req.params.id)
      .populate('catalogId', 'name description')
      .populate('items.productId', 'name imageUrl price size serialNumber weight showWeight type clasp availableWidths');
    // Only populate userId when it's a valid ObjectId
    const tempOrder = await Order.findById(req.params.id).select('userId');
    if (tempOrder && mongoose.Types.ObjectId.isValid(tempOrder.userId)) {
      query = query.populate('userId', 'name email phone');
    }
    const order = await query;

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    // Check permissions - user can see their own orders, admin can see all
    const ownerId = (order.userId && typeof order.userId === 'object')
      ? (order.userId._id || order.userId.id || order.userId).toString()
      : (order.userId ? order.userId.toString() : '');
    if (!canManageOperations(req.user) && ownerId !== req.user.id.toString()) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Ensure size is properly set in the response
    if (order.fulfillmentState === 'ready' && !order.pickedUpAt && !order.pickupCode) {
      order.pickupCode = await ensurePickupCode(order._id);
    }
    const orderWithSizes = {
      ...order.toObject(),
      items: order.items.map(item => ({
        ...item.toObject(),
        // Ensure size comes from the order item first, then from the product
        size: item.size || (item.productId?.size || '')
      }))
    };

    const progress = (await progressForOrders(WorkflowCase, [order])).get(String(order._id));
    const shown = canManageOperations(req.user) ? orderWithSizes : withoutSartlaParts(orderWithSizes);
    res.json({ ...shown, progress });
  } catch (error) {
    console.error('Error fetching order:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /:id/status - Advance the employee order workflow.
router.put('/:id/status', operationsAuth, async (req, res) => {
  try {
    const { status } = req.body;
    const validStatuses = Object.keys(ORDER_TRANSITIONS);

    if (!status || !validStatuses.includes(status)) {
      return res.status(400).json({
        message: 'Valid status is required',
        receivedStatus: status,
        validStatuses
      });
    }

    const order = await transitionOrder(req.params.id, status, req.user.id);

    // 🔔 Send push notification on status change
    const statusMessages = {
      pending: '⏳ Your order is being processed',
      confirmed: '✅ Your order has been confirmed',
      picking: '📋 Your order is being picked',
      packed: '📦 Your order has been packed',
      shipped: '🚚 Your order has been shipped',
      delivered: '🎉 Your order has been delivered',
      cancelled: '❌ Your order has been cancelled'
    };

    try {
      await sendPushToUser(
        User,
        order.userId,
        `Order ${status.toUpperCase()}`,
        statusMessages[status] || `Order status: ${status}`,
        {
          type: 'order',
          orderId: order._id.toString(),
          status: status,
          timestamp: new Date().toISOString()
        }
      );
      console.log(`✅ Push notification sent for order status change to ${status}`);
    } catch (err) {
      console.error('⚠️  Failed to send status update push:', err);
    }

    if (mongoose.Types.ObjectId.isValid(order.userId)) {
      await order.populate('userId', 'name email phone');
    }
    await order.populate('catalogId', 'name description');
    await order.populate('items.productId', 'name imageUrl size serialNumber weight showWeight type stock reservedStock');

    res.json(order);
  } catch (error) {
    console.error('=== STATUS UPDATE ERROR ===');
    res.status(error.statusCode || 500).json({
      message: error.message || 'Server error',
      error: error?.message,
      errorType: error?.name
    });
  }
});

// Statuses in which a validated order can still be stopped.
const CANCELLABLE_AFTER_VALIDATION = ['confirmed', 'picking', 'packed'];

const populateOrder = async (order) => {
  if (mongoose.Types.ObjectId.isValid(order.userId)) {
    await order.populate('userId', 'name email phone');
  }
  await order.populate('catalogId', 'name description');
  await order.populate('items.productId', 'name imageUrl size serialNumber weight showWeight type stock reservedStock');
  return order;
};

const pushToCustomer = (order, title, body, status) => sendPushToUser(
  User,
  order.userId?._id || order.userId,
  title,
  body,
  { type: 'order', orderId: order._id.toString(), status }
).catch(err => console.error('⚠️  Failed to send order push:', err));

// Cancels the order and its tasks. Returns the order and the work to run after
// the answer: telling the customer, the boss and everyone who had a task on it.
const cancelOrderNow = async (req, existingOrder, { customerTitle, customerBody }) => {
  // Work already handed to the workshop: its people must hear the order stopped.
  const openTasks = await WorkflowCase.find({ orderId: existingOrder._id, status: { $nin: ['completed', 'cancelled', 'rejected'] } })
    .select('requestedName assignedTo').lean();

  const order = await populateOrder(await transitionOrder(existingOrder._id, 'cancelled', req.user.id));
  console.log(`Order ${order._id} cancelled by user ${req.user.email}`);

  const after = async () => {
    await pushToCustomer(order, customerTitle, customerBody, 'cancelled');
    if (existingOrder.validationStatus !== 'approved' && !openTasks.length) return;
    const number = order.orderNumber || String(order._id);
    const who = canManageOperations(req.user) ? (req.user.name || req.user.email || 'the shop') : 'the customer';
    const adminIds = await activeAdminIds().catch(() => []);
    const recipients = [...adminIds, ...openTasks.map(task => task.assignedTo).filter(Boolean)]
      .map(String).filter(id => id !== String(req.user.id));
    await notifyUsers(req.app, recipients, {
      title: 'Order cancelled: stop work',
      body: `Order ${number} was cancelled by ${who}. ${openTasks.length} task(s) stopped${openTasks.length ? `: ${[...new Set(openTasks.map(task => task.requestedName))].join(', ')}` : ''}.`,
      type: 'order_cancelled',
      data: { orderId: String(order._id) },
      dedupeKey: `order_cancelled:${order._id}`
    }).catch(err => console.error('⚠️  Failed to notify the shop of a cancel:', err));
  };
  return { order, after };
};

// PUT /:id/cancel - Cancel order (authenticated users).
// Staff cancel at once. A customer cancels at once only while the order still
// waits for validation; after that the press sends a cancel request instead.
router.put('/:id/cancel', auth, async (req, res) => {
  try {
    const existingOrder = await Order.findById(req.params.id);

    if (!existingOrder) {
      return res.status(404).json({ message: 'Order not found' });
    }

    const staff = canManageOperations(req.user);
    const ownerId = String(existingOrder.userId?._id || existingOrder.userId);
    if (!staff && ownerId !== String(req.user.id)) {
      return res.status(403).json({ message: 'Access denied' });
    }

    if (!staff && existingOrder.status !== 'pending') {
      if (!CANCELLABLE_AFTER_VALIDATION.includes(existingOrder.status)) {
        return res.status(409).json({ message: 'This order can no longer be cancelled' });
      }
      const reason = String(req.body?.reason || '').trim().slice(0, 500);
      let order = await Order.findOneAndUpdate(
        { _id: existingOrder._id, status: { $in: CANCELLABLE_AFTER_VALIDATION }, 'cancelRequest.status': { $ne: 'pending' } },
        { $set: { cancelRequest: { status: 'pending', requestedAt: new Date(), requestedBy: req.user.id, reason } } },
        { new: true }
      );
      const alreadyAsked = !order;
      if (alreadyAsked) {
        order = await Order.findById(existingOrder._id);
        if (order?.cancelRequest?.status !== 'pending') {
          return res.status(409).json({ message: 'This order can no longer be cancelled' });
        }
      }
      await populateOrder(order);
      res.json(order);
      if (alreadyAsked) return;

      const number = order.orderNumber || String(order._id);
      const customer = order.userId?.name || order.userId?.email || 'A customer';
      const adminIds = await activeAdminIds().catch(() => []);
      notifyUsers(req.app, adminIds, {
        title: 'Cancel request',
        body: `${customer} asks to cancel order ${number}.${reason ? ` Reason: ${reason}` : ''} Approve or refuse it in Menu -> Customers.`,
        type: 'cancel_requested',
        data: { orderId: String(order._id) },
        dedupeKey: `cancel_requested:${order._id}:${order.cancelRequest.requestedAt.getTime()}`
      }).catch(err => console.error('⚠️  Failed to send cancel request:', err));
      return;
    }

    if (staff && !['pending', ...CANCELLABLE_AFTER_VALIDATION].includes(existingOrder.status)) {
      return res.status(409).json({ message: 'This order can no longer be cancelled' });
    }

    const { order, after } = await cancelOrderNow(req, existingOrder, {
      customerTitle: 'Order Cancelled',
      customerBody: 'Your order has been cancelled'
    });
    res.json(order);
    after();
  } catch (error) {
    console.error('Error cancelling order:', error);
    res.status(error.statusCode || 500).json({ message: error.message || 'Server error' });
  }
});

// POST /:id/cancel-request/approve - the customer's cancel request is accepted.
router.post('/:id/cancel-request/approve', managerAuth, async (req, res) => {
  try {
    const existingOrder = await Order.findById(req.params.id);
    if (!existingOrder) return res.status(404).json({ message: 'Order not found' });
    if (existingOrder.cancelRequest?.status !== 'pending') {
      return res.status(409).json({ message: 'This cancel request was already handled' });
    }
    const { order, after } = await cancelOrderNow(req, existingOrder, {
      customerTitle: 'Order Cancelled',
      customerBody: 'Your cancel request was accepted. Your order is cancelled.'
    });
    await Order.updateOne({ _id: order._id }, { $set: {
      'cancelRequest.status': 'approved',
      'cancelRequest.decidedAt': new Date(),
      'cancelRequest.decidedBy': req.user.id,
      'cancelRequest.decisionNote': String(req.body?.note || '').trim().slice(0, 500)
    } });
    order.cancelRequest.status = 'approved';
    res.json(order);
    after();
  } catch (error) {
    console.error('Error approving cancel request:', error);
    res.status(error.statusCode || 500).json({ message: error.message || 'Server error' });
  }
});

// POST /:id/cancel-request/reject - the order goes on; the customer is told why.
router.post('/:id/cancel-request/reject', managerAuth, async (req, res) => {
  try {
    const note = String(req.body?.note || '').trim().slice(0, 500);
    const order = await Order.findOneAndUpdate(
      { _id: req.params.id, 'cancelRequest.status': 'pending' },
      { $set: {
        'cancelRequest.status': 'rejected',
        'cancelRequest.decidedAt': new Date(),
        'cancelRequest.decidedBy': req.user.id,
        'cancelRequest.decisionNote': note
      } },
      { new: true }
    );
    if (!order) {
      const exists = await Order.exists({ _id: req.params.id });
      return res.status(exists ? 409 : 404).json({ message: exists ? 'This cancel request was already handled' : 'Order not found' });
    }
    res.json(order);
    pushToCustomer(order, 'Cancel request refused', `Your order goes on.${note ? ` ${note}` : ''}`, order.status);
  } catch (error) {
    console.error('Error refusing cancel request:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// DELETE /:id - Hard delete order (admin only)
router.delete('/:id', operationsAuth, async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }
    if (order.inventoryState === 'reserved') {
      return res.status(409).json({ message: 'Cancel this order before deleting it so its stock is restored' });
    }
    await order.deleteOne();
    res.json({ success: true, message: 'Order deleted successfully', order });
  } catch (error) {
    console.error('Error deleting order:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// The counter finishes an order through the same stock rules as every other status change.
router.transitionOrder = transitionOrder;

module.exports = router;
