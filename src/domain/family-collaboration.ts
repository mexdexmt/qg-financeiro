import type { Visibility } from '../repositories/types';

export const TRANSACTION_REVIEW_STATUSES = [
  'NEEDS_REVIEW',
  'REVIEWED',
  'FLAGGED',
] as const;

export type TransactionReviewStatus = (typeof TRANSACTION_REVIEW_STATUSES)[number];

export const TRANSACTION_REACTION_TAGS = [
  'CONFIRMED',
  'QUESTION',
  'SPLIT_50_50',
  'PERSONAL_EXPENSE',
  'HOUSEHOLD_EXPENSE',
] as const;

export type TransactionReactionTag = (typeof TRANSACTION_REACTION_TAGS)[number];

export const OWNERSHIP_FILTERS = ['all', 'mine', 'partner', 'shared'] as const;
export type OwnershipFilter = (typeof OWNERSHIP_FILTERS)[number];

export const COLLABORATION_ERROR_CODES = {
  TRANSACTION_NOT_FOUND: 'TRANSACTION_NOT_FOUND',
  COMMENT_NOT_FOUND: 'COMMENT_NOT_FOUND',
  ASSIGNEE_NOT_FOUND: 'ASSIGNEE_NOT_FOUND',
  VISIBILITY_MISMATCH: 'VISIBILITY_MISMATCH',
} as const;

export interface OwnershipCheckSubject {
  readonly ownerUserId: string;
  readonly visibility: Visibility;
}

/**
 * Pure privacy-safe ownership filter (`INV-1206`):
 * - Always rejects another member's PRIVATE records first.
 * - `'mine'` returns records owned by caller (both PRIVATE and SHARED).
 * - `'partner'` returns STRICTLY SHARED records owned by another member.
 * - `'shared'` returns all SHARED records.
 * - `'all'` returns all visible records (caller PRIVATE + all SHARED).
 */
export function matchesOwnershipFilter(
  subject: OwnershipCheckSubject,
  callerUserId: string,
  filter: OwnershipFilter,
): boolean {
  const isVisible =
    subject.visibility === 'SHARED' || subject.ownerUserId === callerUserId;
  if (!isVisible) {
    return false;
  }

  switch (filter) {
    case 'all':
      return true;
    case 'mine':
      return subject.ownerUserId === callerUserId;
    case 'partner':
      return subject.visibility === 'SHARED' && subject.ownerUserId !== callerUserId;
    case 'shared':
      return subject.visibility === 'SHARED';
  }
}

export interface ReviewInboxSummaryItem {
  readonly reviewStatus: TransactionReviewStatus;
  readonly commentsCount: number;
}

export interface ReviewInboxSummary {
  readonly needsReviewCount: number;
  readonly flaggedCount: number;
  readonly reviewedCount: number;
  readonly commentedCount: number;
}

export function summarizeReviewInbox(
  items: readonly ReviewInboxSummaryItem[],
): ReviewInboxSummary {
  let needsReviewCount = 0;
  let flaggedCount = 0;
  let reviewedCount = 0;
  let commentedCount = 0;

  for (const item of items) {
    if (item.reviewStatus === 'NEEDS_REVIEW') {
      needsReviewCount += 1;
    } else if (item.reviewStatus === 'FLAGGED') {
      flaggedCount += 1;
    } else if (item.reviewStatus === 'REVIEWED') {
      reviewedCount += 1;
    }
    if (item.commentsCount > 0) {
      commentedCount += 1;
    }
  }

  return {
    needsReviewCount,
    flaggedCount,
    reviewedCount,
    commentedCount,
  };
}
