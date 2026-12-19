import { OrderStatus } from '../enums/order-status.enum';

/**
 * Allowed order-status transitions.
 *
 * ## Lifecycle
 *
 * ```
 *   pending    -> confirmed | cancelled
 *   confirmed  -> processing | cancelled
 *   processing -> shipped   | cancelled
 *   shipped    -> delivered
 *   delivered  -> (terminal)
 *   cancelled  -> (terminal)
 * ```
 *
 * `CONFIRMED` is a distinct acknowledgement stage between `PENDING` (order
 * received, not yet reviewed) and `PROCESSING` (preparation underway). This
 * prevents skipping the admin review step and gives the customer a clear
 * confirmation signal before fulfilment work begins.
 *
 * Returns and refunds are deliberately out of scope: a delivered order that comes
 * back needs its own `RETURNED` state and its own stock policy, not a reuse of
 * `CANCELLED` (which would make "we shipped it, then it came back" and "we never
 * shipped it" indistinguishable in the ledger).
 */
const ALLOWED_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  [OrderStatus.PENDING]: [OrderStatus.CONFIRMED, OrderStatus.CANCELLED],
  [OrderStatus.CONFIRMED]: [OrderStatus.PROCESSING, OrderStatus.CANCELLED],
  [OrderStatus.PROCESSING]: [OrderStatus.SHIPPED, OrderStatus.CANCELLED],
  [OrderStatus.SHIPPED]: [OrderStatus.DELIVERED],
  [OrderStatus.DELIVERED]: [],
  [OrderStatus.CANCELLED]: [],
};

/**
 * True when `from -> to` is a legal progression.
 *
 * `from === to` returns false: the caller treats a no-op write separately (it is
 * an idempotent re-send, not a transition), and folding the two together would
 * hide that distinction here.
 */
export const canTransitionOrderStatus = (from: OrderStatus, to: OrderStatus): boolean =>
  ALLOWED_TRANSITIONS[from].includes(to);

/** The legal next statuses from `from`, in declaration order. */
export const allowedNextOrderStatuses = (from: OrderStatus): readonly OrderStatus[] =>
  ALLOWED_TRANSITIONS[from];

/** Statuses with no outgoing transition. Kept explicit so a new enum member fails loudly. */
export const TERMINAL_ORDER_STATUSES: readonly OrderStatus[] = [
  OrderStatus.DELIVERED,
  OrderStatus.CANCELLED,
];

/** Every status that appears in the matrix, for exhaustiveness checks in tests. */
export const ORDER_STATUS_MATRIX_KEYS: readonly OrderStatus[] = Object.values(OrderStatus);
