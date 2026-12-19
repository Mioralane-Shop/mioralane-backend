import mongoose, { PipelineStage } from 'mongoose';
import { Response } from 'express';
import { OrderStatus } from '../enums/order-status.enum';
import { UserModel } from '../auth/user.model';
import { AdminModel } from '../admin/admin.model';
import { Order } from './order.model';
import { Product } from '../product/product.model';
import { Combo } from '../combo/combo.model';
import { AuthenticatedRequest } from '../middleware/auth.middleware';
import { getPaginationParams } from '../utils/pagination';
import {
  OrderItemStockLine,
  recordCancellationRestorations,
} from '../inventory/inventory-transaction.service';
import { releaseCouponUsageForOrder } from '../promotion/promotion.service';
import { recordActivity } from '../activity-log/activity-log.service';
import { canTransitionOrderStatus } from './order-status-transitions';

type AdminOrderUser = {
  id: string;
  username: string;
  email?: string;
  role?: 'user' | 'admin';
};

type AdminOrderItem = {
  itemType: 'product' | 'combo';
  sourceId: string;
  productId?: string;
  comboId?: string;
  title: string;
  quantity: number;
  price: number;
  thumbnail: string;
  fulfillmentType?: 'regular' | 'pre_order';
  preOrderSnapshot?: {
    expectedArrivalDate?: Date | string;
    customerMessage?: string;
    quantityLimit?: number;
  };
};

type RawOrderUser =
  | string
  | mongoose.Types.ObjectId
  | {
    _id?: string | mongoose.Types.ObjectId;
    username?: string;
    email?: string;
    role?: 'user' | 'admin';
  }
  | null
  | undefined;

type RawOrderRecord = {
  _id?: string | mongoose.Types.ObjectId;
  orderNumber?: string;
  user?: RawOrderUser;
  items?: Array<{
    itemType?: 'product' | 'combo';
    sourceId?: string;
    product?: string | mongoose.Types.ObjectId | null;
    combo?: string | mongoose.Types.ObjectId | null;
    title?: string;
    quantity?: number;
    price?: number;
    thumbnail?: string;
    fulfillmentType?: 'regular' | 'pre_order';
    preOrderSnapshot?: {
      expectedArrivalDate?: Date | string;
      customerMessage?: string;
      quantityLimit?: number;
    };
  }>;
  shippingAddress?: {
    name?: string;
    phone?: string;
    division?: string;
    district?: string;
    deliveryZone?: 'inside_dhaka' | 'dhaka_suburban' | 'outside_dhaka';
    area?: string;
    address?: string;
    landmark?: string;
  };
  shipping?: {
    zone?: 'inside_dhaka' | 'dhaka_suburban' | 'outside_dhaka';
    baseCharge?: number;
    finalCharge?: number;
    isFreeDelivery?: boolean;
    freeDeliveryReason?: 'threshold' | 'campaign';
    estimatedMinDays?: number;
    estimatedMaxDays?: number;
  };
  itemsTotal?: number;
  shippingFee?: number;
  totalAmount?: number;
  paymentMethod?: 'cash_on_delivery';
  paymentStatus?: 'pending' | 'paid' | 'failed';
  orderStatus?: OrderStatus;
  statusHistory?: Array<{
    status: OrderStatus;
    changedBy?: string;
    resolvedActorName?: string;
    timestamp: Date | string;
    note?: string;
  }>;
  createdAt?: string | Date;
  updatedAt?: string | Date;
  containsPreOrder?: boolean;
  expectedReadinessDate?: string | Date;
  preOrderReservationsReleased?: boolean;
};

type AdminOrderSummary = {
  id: string;
  orderNumber: string;
  customer: {
    name: string;
    phone: string;
    email?: string;
  };
  createdAt?: string | Date;
  items: AdminOrderItem[];
  itemsCount: number;
  totalAmount: number;
  paymentMethod?: 'cash_on_delivery';
  paymentStatus?: 'pending' | 'paid' | 'failed';
  orderStatus: OrderStatus;
  status: OrderStatus;
  trackingStatus: OrderStatus;
  statusHistory?: Array<{
    status: OrderStatus;
    changedBy?: string;
    /** Human-readable display name resolved from the admin record. */
    resolvedActorName?: string;
    timestamp: string | Date;
    note?: string;
  }>;
  containsPreOrder?: boolean;
  expectedReadinessDate?: string | Date;
};

type AdminOrderDetail = AdminOrderSummary & {
  userId?: string;
  statusHistory?: Array<{
    status: OrderStatus;
    changedBy?: string;
    /** Human-readable display name resolved from the admin record. */
    resolvedActorName?: string;
    timestamp: string | Date;
    note?: string;
  }>;
  shippingAddress: {
    name: string;
    phone: string;
    division?: string;
    district?: string;
    deliveryZone: 'inside_dhaka' | 'dhaka_suburban' | 'outside_dhaka';
    area: string;
    address: string;
    landmark?: string;
  };
  shipping?: {
    zone: 'inside_dhaka' | 'dhaka_suburban' | 'outside_dhaka';
    baseCharge: number;
    finalCharge: number;
    isFreeDelivery: boolean;
    freeDeliveryReason?: 'threshold' | 'campaign';
    estimatedMinDays: number;
    estimatedMaxDays: number;
  };
  itemsTotal: number;
  shippingFee: number;
  updatedAt?: string | Date;
};

const ALLOWED_ORDER_STATUSES = Object.values(OrderStatus);

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

type HttpError = Error & { statusCode?: number; code?: string };

const createHttpError = (statusCode: number, message: string, code?: string): HttpError => {
  const error = new Error(message) as HttpError;
  error.statusCode = statusCode;
  error.code = code;
  return error;
};

const isValidOrderStatus = (status: unknown): status is OrderStatus =>
  typeof status === 'string' && ALLOWED_ORDER_STATUSES.includes(status as OrderStatus);

const releasePreOrderReservation = async (
  item: NonNullable<RawOrderRecord['items']>[number],
  session: mongoose.ClientSession,
  options: { returnToSellableStockOnArrived: boolean }
): Promise<'stock' | 'reservation'> => {
  const quantity = item.quantity ?? 0;

  if (!item.sourceId || !mongoose.Types.ObjectId.isValid(item.sourceId)) {
    throw createHttpError(
      400,
      `Order item ${item.title ?? 'unknown item'} is missing a valid catalog reference`
    );
  }

  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw createHttpError(
      400,
      `Order item ${item.title ?? 'unknown item'} has an invalid quantity`
    );
  }

  if (options.returnToSellableStockOnArrived) {
    const arrivedUpdate = await Product.findOneAndUpdate(
      {
        _id: item.sourceId,
        'preOrder.status': 'arrived',
        'preOrder.reservedQuantity': { $gte: quantity },
      },
      {
        $inc: {
          'preOrder.reservedQuantity': -quantity,
          stock: quantity,
        },
      },
      { returnDocument: 'after', session }
    ).exec();

    if (arrivedUpdate) {
      return 'stock';
    }
  }

  const reservationUpdate = await Product.findOneAndUpdate(
    {
      _id: item.sourceId,
      'preOrder.reservedQuantity': { $gte: quantity },
      ...(options.returnToSellableStockOnArrived ? { 'preOrder.status': { $ne: 'arrived' } } : {}),
    },
    { $inc: { 'preOrder.reservedQuantity': -quantity } },
    { returnDocument: 'after', session }
  ).exec();

  if (!reservationUpdate) {
    throw createHttpError(
      404,
      `Referenced pre-order product was not found for order item ${item.title ?? item.sourceId}`
    );
  }

  return 'reservation';
};

const restoreCancelledOrderItemStock = async (
  item: NonNullable<RawOrderRecord['items']>[number],
  session: mongoose.ClientSession
): Promise<OrderItemStockLine | null> => {
  if (item.itemType !== 'product' && item.itemType !== 'combo') {
    throw createHttpError(400, `Order item ${item.title ?? 'unknown item'} has an invalid itemType`);
  }

  if (!item.sourceId || !mongoose.Types.ObjectId.isValid(item.sourceId)) {
    throw createHttpError(
      400,
      `Order item ${item.title ?? 'unknown item'} is missing a valid catalog reference`
    );
  }

  const quantity = item.quantity ?? 0;

  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw createHttpError(
      400,
      `Order item ${item.title ?? 'unknown item'} has an invalid quantity`
    );
  }

  if (item.itemType === 'product' && item.fulfillmentType === 'pre_order') {
    const released = await releasePreOrderReservation(item, session, {
      returnToSellableStockOnArrived: true,
    });

    // A pre-order that already arrived returns to sellable stock; a pure
    // reservation release does not move `stock`, so it is not a ledger entry.
    return released === 'stock'
      ? { itemType: 'product', itemId: item.sourceId, quantity }
      : null;
  }

  const updatedItem =
    item.itemType === 'combo'
      ? await Combo.findByIdAndUpdate(
        item.sourceId,
        { $inc: { stock: quantity } },
        { returnDocument: 'after', session }
      ).exec()
      : await Product.findByIdAndUpdate(
        item.sourceId,
        { $inc: { stock: quantity } },
        { returnDocument: 'after', session }
      ).exec();

  if (!updatedItem) {
    throw createHttpError(
      404,
      `Referenced ${item.itemType} was not found for cancelled order item ${item.title ?? item.sourceId}`
    );
  }

  return { itemType: item.itemType, itemId: item.sourceId, quantity };
};

const formatOrderUser = (user: RawOrderUser): AdminOrderUser | undefined => {
  if (!user || typeof user === 'string' || user instanceof mongoose.Types.ObjectId) {
    return undefined;
  }

  const idValue = user._id?.toString();
  if (!idValue) {
    return undefined;
  }

  return {
    id: idValue,
    username: user.username ?? 'Unknown customer',
    email: user.email,
    role: user.role,
  };
};

const formatOrderItems = (items: RawOrderRecord['items']): AdminOrderItem[] =>
  (items ?? []).map((item) => ({
    itemType: item.itemType ?? 'product',
    sourceId: item.sourceId ?? '',
    productId: item.product ? item.product.toString() : undefined,
    comboId: item.combo ? item.combo.toString() : undefined,
    title: item.title ?? 'Untitled item',
    quantity: item.quantity ?? 0,
    price: item.price ?? 0,
    thumbnail: item.thumbnail ?? '',
    fulfillmentType: item.fulfillmentType ?? 'regular',
    preOrderSnapshot: item.preOrderSnapshot,
  }));

const formatOrder = (order: RawOrderRecord): AdminOrderSummary | AdminOrderDetail => {
  const id = order._id?.toString() ?? '';
  const items = formatOrderItems(order.items);
  const customerUser = formatOrderUser(order.user);
  const shippingName = order.shippingAddress?.name?.trim() || customerUser?.username || 'Unknown customer';
  const shippingPhone = order.shippingAddress?.phone?.trim() || '';

  const base = {
    id,
    orderNumber: order.orderNumber ?? '',
    customer: {
      name: shippingName,
      phone: shippingPhone,
      email: customerUser?.email,
    },
    createdAt: order.createdAt,
    items,
    itemsCount: items.length,
    totalAmount: order.totalAmount ?? 0,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    orderStatus: order.orderStatus ?? OrderStatus.PENDING,
    status: order.orderStatus ?? OrderStatus.PENDING,
    trackingStatus: order.orderStatus ?? OrderStatus.PENDING,
    containsPreOrder:
      order.containsPreOrder ?? items.some((item) => item.fulfillmentType === 'pre_order'),
    expectedReadinessDate: order.expectedReadinessDate,
    statusHistory: order.statusHistory,
  };

  if (!order.shippingAddress) {
    return base;
  }

  return {
    ...base,
    userId: customerUser?.id,
    statusHistory: order.statusHistory,
    shippingAddress: {
      name: shippingName,
      phone: shippingPhone,
      division: order.shippingAddress.division,
      district: order.shippingAddress.district,
      deliveryZone: order.shippingAddress.deliveryZone ?? 'inside_dhaka',
      area: order.shippingAddress.area ?? '',
      address: order.shippingAddress.address ?? '',
      landmark: order.shippingAddress.landmark,
    },
    shipping: order.shipping?.zone
      ? {
        zone: order.shipping.zone,
        baseCharge: order.shipping.baseCharge ?? order.shippingFee ?? 0,
        finalCharge: order.shipping.finalCharge ?? order.shippingFee ?? 0,
        isFreeDelivery: Boolean(order.shipping.isFreeDelivery),
        freeDeliveryReason: order.shipping.freeDeliveryReason,
        estimatedMinDays: order.shipping.estimatedMinDays ?? 0,
        estimatedMaxDays: order.shipping.estimatedMaxDays ?? 0,
      }
      : undefined,
    itemsTotal: order.itemsTotal ?? 0,
    shippingFee: order.shippingFee ?? 0,
    updatedAt: order.updatedAt,
  };
};

const buildBaseMatch = (orderStatus: string | undefined, paymentStatus: string | undefined) => {
  const match: Record<string, unknown> = {};

  if (isValidOrderStatus(orderStatus)) {
    match.orderStatus = orderStatus;
  }

  if (paymentStatus && ['pending', 'paid', 'failed'].includes(paymentStatus)) {
    match.paymentStatus = paymentStatus;
  }

  return match;
};

const buildSearchMatch = (search: string | undefined) => {
  const query = search?.trim();
  if (!query) {
    return null;
  }

  const escaped = escapeRegex(query);

  return {
    $or: [
      { orderNumber: { $regex: escaped, $options: 'i' } },
      { 'shippingAddress.name': { $regex: escaped, $options: 'i' } },
      { 'shippingAddress.phone': { $regex: escaped, $options: 'i' } },
      { 'shippingAddress.area': { $regex: escaped, $options: 'i' } },
      { 'user.username': { $regex: escaped, $options: 'i' } },
      { 'user.email': { $regex: escaped, $options: 'i' } },
    ],
  };
};

export const getAdminOrders = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const { page, limit } = getPaginationParams(
    req.query.page ? Number(req.query.page) : 1,
    req.query.limit ? Number(req.query.limit) : 10
  );
  const search = typeof req.query.search === 'string' ? req.query.search : undefined;
  const orderStatus = typeof req.query.orderStatus === 'string' ? req.query.orderStatus : undefined;
  const paymentStatus = typeof req.query.paymentStatus === 'string' ? req.query.paymentStatus : undefined;
  const fulfillment = typeof req.query.fulfillment === 'string' ? req.query.fulfillment : undefined;

  const baseMatch = buildBaseMatch(orderStatus, paymentStatus);
  if (fulfillment === 'regular') {
    baseMatch.containsPreOrder = { $ne: true };
  } else if (fulfillment === 'pre_order') {
    baseMatch.containsPreOrder = true;
  }
  const searchMatch = buildSearchMatch(search);

  const pipeline: PipelineStage[] = [
    { $match: baseMatch },
    {
      $lookup: {
        from: UserModel.collection.name,
        localField: 'user',
        foreignField: '_id',
        as: 'user',
      },
    },
    {
      $unwind: {
        path: '$user',
        preserveNullAndEmptyArrays: true,
      },
    },
  ];

  if (searchMatch) {
    pipeline.push({ $match: searchMatch });
  }

  pipeline.push(
    { $sort: { createdAt: -1 } },
    {
      $facet: {
        items: [{ $skip: (page - 1) * limit }, { $limit: limit }],
        meta: [{ $count: 'count' }],
      },
    },
  );

  const [result] = await Order.aggregate(pipeline);

  const orders = (result?.items ?? []).map((order: RawOrderRecord) => formatOrder(order) as AdminOrderSummary);
  const total = result?.meta?.[0]?.count ?? 0;

  res.status(200).json({
    success: true,
    count: orders.length,
    page,
    limit,
    totalPages: Math.max(Math.ceil(total / limit), 1),
    orders,
  });
};

export const getAdminOrderById = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  const rawId = req.params.id;
  const orderId = Array.isArray(rawId) ? rawId[0] : rawId;

  if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
    res.status(400).json({ success: false, message: 'Invalid order ID' });
    return;
  }

  const order = (await Order.findById(orderId).lean().exec()) as RawOrderRecord | null;

  if (!order) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }

  const customer = await UserModel.findById(order.user ?? undefined)
    .select('username email role')
    .lean()
    .exec();

  // Resolve admin identities stored in statusHistory.changedBy so the UI
  // never has to display a raw MongoDB ObjectId.
  //
  // One batched query covers all entries: collect the distinct IDs that look
  // like ObjectIds, fetch matching admin records, then annotate each entry
  // with a display name in priority order: name → email → undefined.
  // Entries whose changedBy is absent, non-ObjectId, or belongs to a deleted
  // admin receive no resolvedActorName; the UI falls back to "Admin".
  const rawHistory = order.statusHistory ?? [];
  const adminIdStrings = [
    ...new Set(
      rawHistory
        .map((e) => e.changedBy)
        .filter((id): id is string => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id))
    ),
  ];

  const adminNameMap = new Map<string, string>();

  if (adminIdStrings.length > 0) {
    const admins = await AdminModel.find({ _id: { $in: adminIdStrings } })
      .select('name email')
      .lean()
      .exec();

    for (const admin of admins) {
      const displayName =
        (admin as { name?: string; email?: string }).name?.trim() ||
        (admin as { name?: string; email?: string }).email?.trim();

      if (displayName) {
        adminNameMap.set((admin._id as mongoose.Types.ObjectId).toString(), displayName);
      }
    }
  }

  const resolvedHistory = rawHistory.map((entry) => ({
    ...entry,
    resolvedActorName: entry.changedBy ? (adminNameMap.get(entry.changedBy) ?? undefined) : undefined,
  }));

  const responseOrder = formatOrder({
    ...order,
    statusHistory: resolvedHistory,
    user: customer
      ? {
        _id: customer._id,
        username: customer.username,
        email: customer.email,
        role: customer.role,
      }
      : order.user,
  }) as AdminOrderDetail;

  res.status(200).json({
    success: true,
    order: responseOrder,
  });
};

export const updateAdminOrderStatus = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  const rawId = req.params.id;
  const orderId = Array.isArray(rawId) ? rawId[0] : rawId;
  const nextStatus = req.body?.orderStatus;

  if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
    res.status(400).json({ success: false, message: 'Invalid order ID' });
    return;
  }

  if (!isValidOrderStatus(nextStatus)) {
    res.status(400).json({
      success: false,
      message: `orderStatus must be one of: ${ALLOWED_ORDER_STATUSES.join(', ')}`,
    });
    return;
  }

  const session = await mongoose.startSession();

  try {
    const updatedOrder = (await session.withTransaction(async () => {
      const order = await Order.findById(orderId).session(session).exec();

      if (!order) {
        throw createHttpError(404, 'Order not found');
      }

      const currentStatus = order.orderStatus ?? OrderStatus.PENDING;

      if (currentStatus === OrderStatus.CANCELLED) {
        throw createHttpError(
          400,
          'Cancelled orders cannot be updated'
        );
      }

      // NOTE (P1.3, R7): two *concurrent* cancels are prevented by MongoDB's
      // write conflict on the order document below rather than by an explicit
      // predicate here — there is no atomic "cancel once" guard in this code. The
      // sequential case is fully guarded (the CANCELLED block above, plus the
      // same-status no-op below), and the ledger's unique index rejects a second
      // restoration row. Recording it because the safety here is a property of
      // the transaction, not of the code.
      if (currentStatus === nextStatus) {
        return order.toObject() as RawOrderRecord;
      }

      // P1.3 (R4): the value being a valid status was never enough — the
      // transition has to be a legal progression. Without this, DELIVERED ->
      // CANCELLED was accepted and restored stock for delivered goods.
      if (!canTransitionOrderStatus(currentStatus, nextStatus)) {
        throw createHttpError(
          400,
          `Order status cannot change from ${currentStatus} to ${nextStatus}`,
          'INVALID_STATUS_TRANSITION'
        );
      }

      if (nextStatus === OrderStatus.SHIPPED && order.containsPreOrder) {
        const preOrderProductIds = order.items
          .filter((item: { itemType?: string; fulfillmentType?: string }) => item.itemType === 'product' && item.fulfillmentType === 'pre_order')
          .map((item: { sourceId?: string }) => item.sourceId)
          .filter((id: string | undefined): id is string =>
            typeof id === 'string' && mongoose.Types.ObjectId.isValid(id)
          );
        const arrivedProducts = await Product.countDocuments({
          _id: { $in: preOrderProductIds },
          $or: [
            { availabilityMode: 'in_stock' },
            { 'preOrder.status': 'arrived' },
          ],
        }).session(session);

        if (arrivedProducts !== preOrderProductIds.length) {
          throw createHttpError(
            400,
            'Orders containing unarrived pre-order items cannot be marked shipped.'
          );
        }
      }

      let restoredStockLineCount = 0;
      let couponUsageReleased = false;

      if (nextStatus === OrderStatus.CANCELLED) {
        const restoredStockLines: OrderItemStockLine[] = [];

        for (const item of order.items) {
          if (item.fulfillmentType === 'pre_order' && order.preOrderReservationsReleased) {
            continue;
          }
          const restored = await restoreCancelledOrderItemStock(item as NonNullable<RawOrderRecord['items']>[number], session);

          if (restored) {
            restoredStockLines.push(restored);
          }
        }

        if (order.containsPreOrder) {
          order.preOrderReservationsReleased = true;
        }

        // One restoration per order + item: the ledger's unique index makes a
        // repeated cancellation a no-op instead of a second stock increase.
        if (restoredStockLines.length > 0) {
          await recordCancellationRestorations(
            orderId,
            req.user.id,
            'admin',
            restoredStockLines,
            session
          );
        }

        restoredStockLineCount = restoredStockLines.length;

        // P1.6-followup-a: restoring stock was the only reversal a cancellation
        // performed, so `coupon.usageCount`, the per-customer counter and the
        // per-order `CouponUsage` row all survived it. A customer could spend a
        // `perCustomerUsageLimit: 1` coupon, cancel, and spend it again.
        //
        // Same transaction as the stock restore, so a partially-cancelled order
        // cannot exist: either the stock AND the coupon accounting both go back,
        // or neither does. Runs after the restore deliberately — the release is
        // the new behaviour, and keeping it last means a stock failure still
        // leaves the code path it had before.
        couponUsageReleased = await releaseCouponUsageForOrder(
          { _id: order._id, user: order.user, coupon: order.coupon },
          session
        );
      }

      if (nextStatus === OrderStatus.DELIVERED && order.containsPreOrder && !order.preOrderReservationsReleased) {
        for (const item of order.items) {
          if (item.fulfillmentType === 'pre_order') {
            await releasePreOrderReservation(
              item as NonNullable<RawOrderRecord['items']>[number],
              session,
              { returnToSellableStockOnArrived: false }
            );
          }
        }
        order.preOrderReservationsReleased = true;
      }

      order.orderStatus = nextStatus;
      order.statusHistory = [
        ...(order.statusHistory ?? []),
        {
          status: nextStatus,
          changedBy: req.user?.id,
          timestamp: new Date(),
        },
      ] as typeof order.statusHistory;
      await order.save({ session });

      // Shares the transaction: a failed status change never leaves a
      // misleading audit entry behind.
      await recordActivity(req, {
        action: nextStatus === OrderStatus.CANCELLED ? 'CANCEL' : 'STATUS_CHANGE',
        entityType: 'ORDER',
        entityId: orderId,
        entityName: order.orderNumber ?? orderId,
        description:
          nextStatus === OrderStatus.CANCELLED
            ? `Cancelled order ${order.orderNumber ?? orderId}`
            : `Changed order ${order.orderNumber ?? orderId} status to ${nextStatus}`,
        before: { orderStatus: currentStatus },
        after: { orderStatus: nextStatus },
        metadata: { restoredStockLineCount, couponUsageReleased },
        session,
      });

      return order.toObject() as RawOrderRecord;
    })) as RawOrderRecord;

    const customer = await UserModel.findById(updatedOrder.user ?? undefined)
      .select('username email role')
      .lean()
      .exec();

    res.status(200).json({
      success: true,
      message: 'Order status updated successfully',
      order: formatOrder({
        ...updatedOrder,
        user: customer
          ? {
            _id: customer._id,
            username: customer.username,
            email: customer.email,
            role: customer.role,
          }
          : updatedOrder.user,
      }),
    });
  } catch (error) {
    const httpError = error as HttpError;
    const transactionUnsupported =
      error instanceof Error &&
      /transaction numbers are only allowed|replica set|mongos|Transaction numbers/i.test(
        error.message
      );

    if (transactionUnsupported) {
      res.status(503).json({
        success: false,
        message:
          'MongoDB transactions are not supported by the current deployment topology. Order cancellation cannot complete safely without a replica set or compatible MongoDB setup.',
      });
      return;
    }

    if (httpError.statusCode) {
      res.status(httpError.statusCode).json({
        success: false,
        message: httpError.message,
        code: httpError.code,
      });
      return;
    }

    console.error('[updateAdminOrderStatus]', error);
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  } finally {
    await session.endSession();
  }
};
