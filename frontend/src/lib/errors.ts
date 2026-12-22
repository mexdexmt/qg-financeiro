import { ApiClientError } from '../api/client';

const FRIENDLY_ERROR_MAP: Record<string, string> = {
  INVALID_CREDENTIALS: 'Invalid email or password. Please verify your credentials and try again.',
  REGISTRATION_DISABLED:
    'Public registration is disabled on this self-hosted instance. Contact the workspace owner or sign in with an existing account.',
  EMAIL_ALREADY_REGISTERED: 'An account with this email address is already registered.',
  INSUFFICIENT_ROLE: 'Your role in this workspace is read-only (VIEWER). Write actions are restricted.',
  CREDIT_LIMIT_EXCEEDED:
    'Purchase exceeds the card available credit limit. Reduce the amount or enable "Allow over-limit purchase".',
  PAYMENT_EXCEEDS_STATEMENT_DUE:
    'Payment amount exceeds the remaining unpaid balance on this statement.',
  STATEMENT_ALREADY_PAID: 'This statement has already been fully paid.',
  STATEMENT_NOTHING_DUE: 'This statement has no amount due.',
  LIABILITY_ACCOUNT_ALREADY_LINKED: 'This liability account is already linked to another credit card.',
  ACCOUNT_NAME_CONFLICT: 'An active account with this name already exists in the selected visibility scope.',
  VISIBILITY_MISMATCH:
    'Visibility mismatch: a SHARED card or transaction cannot reference a PRIVATE account.',
  CURRENCY_MISMATCH: 'Selected accounts and cards must share the exact same currency.',
  INVALID_ACCOUNT_TYPE: 'Selected account has an incompatible type for this operation.',
  UNBALANCED_LEDGER_ENTRIES: 'Double-entry transaction is not balanced (entries must sum to exactly R$ 0,00).',
  IDEMPOTENCY_KEY_CONFLICT:
    'A different payload was already submitted with this Idempotency-Key. Reset the form and try again.',
  TRANSACTION_ALREADY_REVERSED: 'This transaction has already been reversed.',
  REVERSAL_OF_REVERSAL_FORBIDDEN: 'Reversal transactions cannot be reversed again.',
  ARCHIVED_ACCOUNT: 'Cannot post entries to an archived account.',
  ARCHIVED_CARD: 'Cannot post purchases to an archived credit card.',
  INVALID_BASIS_POINTS_SUM:
    'Allocation bucket percentages must sum to exactly 100.00% (10,000 basis points).',
  DUPLICATE_BUCKET_NAME: 'Each allocation bucket in the set must have a unique name.',
  DUPLICATE_LINKED_ACCOUNT:
    'Each active allocation bucket must link to a distinct ASSET account.',
  BUCKETS_NOT_CONFIGURED:
    'No allocation buckets are configured for this scope yet. Configure your 100.00% rules first.',
  BUCKET_ACCOUNT_UNLINKED:
    'Every funded bucket (> 0 cents) must be linked to an active ASSET account before applying an income split.',
  NO_EXTERNAL_TRANSFER_REQUIRED:
    'All funded buckets already point to the selected source account; no external transfer is required.',
  BUCKET_NOT_FOUND: 'Allocation bucket was not found or is not accessible in this scope.',
  GOAL_NOT_FOUND: 'Savings goal was not found or has already been archived.',
};

export function formatApiError(err: unknown): string {
  if (err instanceof ApiClientError) {
    if (err.code === 'RATE_LIMIT_EXCEEDED') {
      const waitText = err.retryAfterSeconds
        ? ` Please wait ${err.retryAfterSeconds}s before retrying.`
        : ' Please wait a moment before retrying.';
      return `Rate limit exceeded.${waitText}`;
    }

    if (err.code === 'VALIDATION_ERROR' && err.details && err.details.length > 0) {
      const detailSummary = err.details
        .slice(0, 3)
        .map((d) => (d.path ? `${d.path}: ${d.message}` : d.message))
        .join(' • ');
      return `Validation failed: ${detailSummary}`;
    }

    return FRIENDLY_ERROR_MAP[err.code] ?? err.message;
  }

  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }

  return 'An unexpected error occurred. Please try again.';
}
