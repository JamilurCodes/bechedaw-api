import { Router } from "express";
import verifyToken from "../../middleware/verifyToken.js";
import { requireAdmin, requireApprovedSeller } from "../../middleware/roles.js";
import { paymentLimiter, writeLimiter } from "../../middleware/rateLimit.js";
import {
  adminGetOrderHandler,
  adminListOrdersHandler,
  adminListTransactionsHandler,
  adminRefundOrderHandler,
  cancelOrderHandler,
  createCheckoutHandler,
  deliverOrderHandler,
  myOrdersHandler,
  orderDetailHandler,
  paymentStatusHandler,
  receiptHandler,
  sellerSalesHandler,
  shipOrderHandler,
  verifyCheckoutHandler,
} from "./controller.js";

/** Payments mounted at /api/payments — Stripe Checkout; optional webhook is mounted in app.js before JSON parsing. */
export const paymentsRouter = Router();
paymentsRouter.use(verifyToken);
paymentsRouter.post("/checkout", paymentLimiter, createCheckoutHandler);
paymentsRouter.get("/verify", paymentLimiter, verifyCheckoutHandler);
paymentsRouter.get("/status/:orderId", paymentStatusHandler);
paymentsRouter.get("/receipt/:orderId", receiptHandler);

/** Buyer/seller order routes mounted at /api/orders */
export const ordersRouter = Router();
ordersRouter.use(verifyToken);
ordersRouter.get("/my", myOrdersHandler);
ordersRouter.get("/:id", orderDetailHandler);
ordersRouter.post("/:id/ship", writeLimiter, shipOrderHandler);
ordersRouter.post("/:id/deliver", writeLimiter, deliverOrderHandler);
ordersRouter.post("/:id/cancel", writeLimiter, cancelOrderHandler);

/** Seller sales list mounted at /api/seller/sales — approved sellers only */
export const sellerSalesRouter = Router();
sellerSalesRouter.use(verifyToken, requireApprovedSeller);
sellerSalesRouter.get("/", sellerSalesHandler);

/** Admin orders mounted at /api/admin/orders */
export const adminOrdersRouter = Router();
adminOrdersRouter.use(verifyToken, requireAdmin);
adminOrdersRouter.get("/", adminListOrdersHandler);
adminOrdersRouter.get("/:id", adminGetOrderHandler);
adminOrdersRouter.post("/:id/refund", writeLimiter, adminRefundOrderHandler);

/** Admin transactions mounted at /api/admin/transactions */
export const adminTransactionsRouter = Router();
adminTransactionsRouter.use(verifyToken, requireAdmin);
adminTransactionsRouter.get("/", adminListTransactionsHandler);
