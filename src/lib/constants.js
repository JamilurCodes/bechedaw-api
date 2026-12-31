export const ROLES = ["admin", "user", "seller"];
export const SELLER_STATUSES = ["pending", "approved", "rejected"];
export const LISTING_CONDITIONS = ["new", "like-new", "used", "refurbished"];
export const LISTING_STATUSES = ["pending", "approved", "rejected", "sold"];
export const ORDER_STATUSES = ["pending", "confirmed", "shipped", "delivered", "cancelled", "refunded"];
export const PAYMENT_STATUSES = ["pending", "paid", "failed", "refunded"];
export const APPLICATION_STATUSES = ["pending", "approved", "rejected"];

export const LISTING_SORTS = {
  newest: { createdAt: -1, _id: -1 },
  price_asc: { priceMinor: 1, createdAt: -1 },
  price_desc: { priceMinor: -1, createdAt: -1 },
  popular: { views: -1, createdAt: -1 },
};

export const PUBLIC_LISTING_STATUSES = ["approved", "sold"];

export const LISTING_LIMITS = {
  maxImages: 6,
  maxTitle: 120,
  minTitle: 5,
  maxDescription: 3000,
  minDescription: 20,
  maxPriceMajor: 100000000,
  maxLocation: 80,
  maxSearchLength: 100,
  maxPageSize: 48,
};

export const RESERVATION_TTL_MS = 40 * 60 * 1000; // Stripe Checkout session expires at 30-31 min
export const CHECKOUT_SESSION_TTL_SECONDS = 31 * 60;

export const NOTIFICATION_TYPES = {
  SELLER_APPLICATION_APPROVED: "seller_application_approved",
  SELLER_APPLICATION_REJECTED: "seller_application_rejected",
  SELLER_APPROVED: "seller_approved",
  SELLER_REJECTED: "seller_rejected",
  LISTING_APPROVED: "listing_approved",
  LISTING_REJECTED: "listing_rejected",
  NEW_ORDER: "new_order",
  PAYMENT_SUCCESS: "payment_success",
  PAYMENT_REFUNDED: "payment_refunded",
  ORDER_SHIPPED: "order_shipped",
  ORDER_DELIVERED: "order_delivered",
  ORDER_CANCELLED: "order_cancelled",
  ORDER_REFUNDED: "order_refunded",
  REVIEW_RECEIVED: "review_received",
};
