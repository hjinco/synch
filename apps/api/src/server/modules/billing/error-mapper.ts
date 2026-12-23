import { BillingApplicationError, type BillingApplicationErrorCode } from "./errors";

const billingErrors = {
  organization_required: { status: 400, message: "user has no organization" },
  plan_not_available: { status: 400, message: "plan is not available for checkout" },
  subscription_already_active: { status: 409, message: "paid subscription is already active" },
  billing_permission_required: {
    status: 403,
    message: "organization billing permission is required",
  },
  subscription_not_active: { status: 409, message: "no active subscription to change" },
  subscription_plan_unchanged: {
    status: 409,
    message: "subscription already uses the requested plan",
  },
  billing_interval_downgrade_not_allowed: {
    status: 409,
    message: "switching from annual to monthly billing is not available",
  },
  billing_customer_not_found: { status: 404, message: "billing customer was not found" },
  billing_email_unavailable: {
    status: 409,
    message:
      "This email cannot be used for this organization's billing. Ask an organization owner or admin with a different email to start checkout.",
  },
  subscription_canceled: { status: 409, message: "subscription is already canceled" },
  payment_failed: { status: 402, message: "payment for the plan change failed" },
  subscription_locked: { status: 409, message: "subscription is already being updated" },
  invalid_billing_portal_return_path: {
    status: 400,
    message: "invalid billing portal return path",
  },
} satisfies Record<BillingApplicationErrorCode, { status: number; message: string }>;

export function mapBillingApplicationError(error: unknown): Response | undefined {
  if (!(error instanceof BillingApplicationError) && !isBillingErrorLike(error)) {
    return undefined;
  }
  // Errors transported across runtimes may carry a code from a newer version.
  const mapped = isBillingErrorCode(error.code) ? billingErrors[error.code] : undefined;
  return new Response(
    JSON.stringify(
      {
        error: error.code,
        message: mapped?.message,
      },
      null,
      2,
    ),
    {
      status: mapped?.status ?? 409,
      headers: { "content-type": "application/json; charset=utf-8" },
    },
  );
}

function isBillingErrorCode(code: string): code is BillingApplicationErrorCode {
  return Object.hasOwn(billingErrors, code);
}

function isBillingErrorLike(error: unknown): error is { code: string } {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "BillingApplicationError" &&
    "code" in error &&
    typeof error.code === "string"
  );
}
