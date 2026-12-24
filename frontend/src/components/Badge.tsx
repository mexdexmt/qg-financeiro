import type { ReactNode } from 'react';
import type {
  AccountType,
  BucketCategory,
  GoalProjectionStatus,
  InstallmentItemStatus,
  InstallmentPlanStatus,
  InviteStatus,
  StatementStatus,
  Visibility,
  WorkspaceRole,
  WorkspaceType,
} from '../api/types';
import { useI18n } from '../i18n/I18nContext';

export type BadgeTone = 'neutral' | 'orange' | 'warm' | 'graphite' | 'amber' | 'danger';

const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: 'border-[#E2E8F0] bg-[#F1F5F9] text-[#475569]',
  orange: 'border-[#FFD8BF] bg-[#FFF0E6] text-[#D9480F]',
  warm: 'border-orange-200 bg-orange-50 text-[#C2410C]',
  graphite: 'border-[#111317] bg-[#111317] text-white',
  amber: 'border-amber-200 bg-amber-50 text-amber-800',
  danger: 'border-red-200 bg-[#FEF2F2] text-[#DC2626]',
};

export function Badge({
  children,
  tone = 'neutral',
  className = '',
}: {
  children: ReactNode;
  tone?: BadgeTone;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap ${TONE_CLASSES[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function VisibilityBadge({ visibility }: { visibility: Visibility }) {
  const { t } = useI18n();
  return (
    <Badge tone={visibility === 'SHARED' ? 'orange' : 'neutral'}>
      {t.enums.visibility[visibility]}
    </Badge>
  );
}

export function WorkspaceTypeBadge({ type }: { type: WorkspaceType }) {
  const { t } = useI18n();
  return (
    <Badge tone={type === 'FAMILY' ? 'orange' : 'neutral'}>
      {t.enums.workspaceType[type]}
    </Badge>
  );
}

export function RoleBadge({ role }: { role: WorkspaceRole }) {
  const { t } = useI18n();
  const tone: BadgeTone =
    role === 'OWNER' ? 'neutral' : role === 'PARTNER' ? 'warm' : 'amber';
  return <Badge tone={tone}>{t.enums.role[role]}</Badge>;
}

export function StatementStatusBadge({ status }: { status: StatementStatus }) {
  const { t } = useI18n();
  const toneMap: Record<StatementStatus, BadgeTone> = {
    OPEN: 'orange',
    CLOSED: 'neutral',
    PARTIAL: 'amber',
    PAID: 'neutral',
    OVERDUE: 'danger',
  };
  return <Badge tone={toneMap[status]}>{t.enums.statementStatus[status]}</Badge>;
}

export function InstallmentStatusBadge({
  status,
}: {
  status: InstallmentPlanStatus | InstallmentItemStatus;
}) {
  const { t } = useI18n();
  const toneMap: Record<InstallmentPlanStatus | InstallmentItemStatus, BadgeTone> = {
    ACTIVE: 'orange',
    SCHEDULED: 'neutral',
    BILLED: 'amber',
    PAID: 'neutral',
    COMPLETED: 'orange',
    CANCELLED: 'danger',
  };
  return <Badge tone={toneMap[status]}>{t.enums.installmentStatus[status]}</Badge>;
}

export function AccountTypeBadge({ type }: { type: AccountType }) {
  const { t } = useI18n();
  const toneMap: Record<AccountType, BadgeTone> = {
    ASSET: 'orange',
    LIABILITY: 'amber',
    INCOME: 'warm',
    EXPENSE: 'neutral',
    EQUITY: 'neutral',
  };
  return <Badge tone={toneMap[type]}>{t.enums.accountType[type]}</Badge>;
}

export function BucketCategoryBadge({ category }: { category: BucketCategory }) {
  const { t } = useI18n();
  const toneMap: Record<BucketCategory, BadgeTone> = {
    EMERGENCY_RESERVE: 'orange',
    FIXED_INCOME: 'warm',
    VARIABLE_INCOME: 'neutral',
    ESSENTIALS: 'neutral',
    GOALS: 'orange',
    CUSTOM: 'neutral',
  };
  return <Badge tone={toneMap[category]}>{t.enums.bucketCategory[category]}</Badge>;
}

export function GoalProjectionBadge({ status }: { status: GoalProjectionStatus }) {
  const { t } = useI18n();
  const toneMap: Record<GoalProjectionStatus, BadgeTone> = {
    COMPLETED: 'orange',
    ON_TRACK: 'warm',
    BEHIND: 'amber',
    NO_CONTRIBUTION: 'neutral',
  };
  return <Badge tone={toneMap[status]}>{t.enums.goalProjection[status]}</Badge>;
}

export function InviteStatusBadge({ status }: { status: InviteStatus }) {
  const { t } = useI18n();
  const toneMap: Record<InviteStatus, BadgeTone> = {
    PENDING: 'orange',
    ACCEPTED: 'warm',
    REVOKED: 'neutral',
    EXPIRED: 'amber',
  };
  return <Badge tone={toneMap[status]}>{t.enums.inviteStatus[status]}</Badge>;
}
