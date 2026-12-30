export const STRIPE_WEBHOOK_PATH = "/stripe/webhook";

// Events handled by http.ts, extraUsageBilling.ts and @convex-dev/stripe.
export const STRIPE_WEBHOOK_EVENTS = [
  "charge.refund.updated",
  "charge.refunded",
  "checkout.session.async_payment_failed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.completed",
  "customer.created",
  "customer.deleted",
  "customer.subscription.created",
  "customer.subscription.deleted",
  "customer.subscription.updated",
  "customer.updated",
  "invoice.created",
  "invoice.finalized",
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.payment_succeeded",
  "invoice.updated",
  "invoice.voided",
  "payment_intent.succeeded",
  "refund.failed",
  "refund.updated",
] as const;
