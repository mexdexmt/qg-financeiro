import type { ReactNode } from 'react';
import type {
  AccountType,
  BucketCategory,
  GoalProjectionStatus,
  InstallmentItemStatus,
  InstallmentPlanStatus,
  StatementStatus,
  Visibility,
  WorkspaceRole,
  WorkspaceType,
} from '../api/types';

type BadgeTone = 'slate' | 'emerald' | 'teal' | 'amber' | 'rose' | 'indigo' | 'sky';

const TONE_CLASSES: Record<BadgeTone, string> = {
  slate: 'border-slate-700/80 bg-slate-800/70 text-slate-300',
  emerald: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  teal: 'border-teal-500/30 bg-teal-500/10 text-teal-300',
  amber: 'border-amber-500/35 bg-amber-500/10 text-amber-300',
  rose: 'border-rose-500/35 bg-rose-500/10 text-rose-300',
  indigo: 'border-indigo-500/35 bg-indigo-500/10 text-indigo-300',
  sky: 'border-sky-500/35 bg-sky-500/10 text-sky-300',
};

export function Badge({
  children,
  tone = 'slate',
  className = '',
}: {
  children: ReactNode;
  tone?: BadgeTone;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium tracking-wide ${TONE_CLASSES[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function VisibilityBadge({ visibility }: { visibility: Visibility }) {
  return (
    <Badge tone={visibility === 'SHARED' ? 'sky' : 'slate'}>
      {visibility}
    </Badge>
  );
}

export function WorkspaceTypeBadge({ type }: { type: WorkspaceType }) {
  return (
    <Badge tone={type === 'FAMILY' ? 'teal' : 'indigo'}>
      {type}
    </Badge>
  );
}

export function RoleBadge({ role }: { role: WorkspaceRole }) {
  const tone: BadgeTone =
    role === 'OWNER' ? 'emerald' : role === 'PARTNER' ? 'sky' : 'amber';
  return <Badge tone={tone}>{role}</Badge>;
}

export function StatementStatusBadge({ status }: { status: StatementStatus }) {
  const toneMap: Record<StatementStatus, BadgeTone> = {
    OPEN: 'sky',
    CLOSED: 'indigo',
    PARTIAL: 'amber',
    PAID: 'emerald',
    OVERDUE: 'rose',
  };
  return <Badge tone={toneMap[status]}>{status}</Badge>;
}

export function InstallmentStatusBadge({
  status,
}: {
  status: InstallmentPlanStatus | InstallmentItemStatus;
}) {
  const toneMap: Record<InstallmentPlanStatus | InstallmentItemStatus, BadgeTone> = {
    ACTIVE: 'sky',
    SCHEDULED: 'slate',
    BILLED: 'amber',
    PAID: 'emerald',
    COMPLETED: 'emerald',
    CANCELLED: 'rose',
  };
  return <Badge tone={toneMap[status]}>{status}</Badge>;
}

export function AccountTypeBadge({ type }: { type: AccountType }) {
  const toneMap: Record<AccountType, BadgeTone> = {
    ASSET: 'emerald',
    LIABILITY: 'rose',
    INCOME: 'teal',
    EXPENSE: 'amber',
    EQUITY: 'indigo',
  };
  return <Badge tone={toneMap[type]}>{type}</Badge>;
}

export function BucketCategoryBadge({ category }: { category: BucketCategory }) {
  const labelMap: Record<BucketCategory, string> = {
    EMERGENCY_RESERVE: 'Emergency Reserve',
    FIXED_INCOME: 'Fixed Income',
    VARIABLE_INCOME: 'Variable Income',
    ESSENTIALS: 'Essentials',
    GOALS: 'Goals',
    CUSTOM: 'Custom',
  };
  const toneMap: Record<BucketCategory, BadgeTone> = {
    EMERGENCY_RESERVE: 'emerald',
    FIXED_INCOME: 'sky',
    VARIABLE_INCOME: 'indigo',
    ESSENTIALS: 'amber',
    GOALS: 'teal',
    CUSTOM: 'slate',
  };
  return <Badge tone={toneMap[category]}>{labelMap[category]}</Badge>;
}

export function GoalProjectionBadge({ status }: { status: GoalProjectionStatus }) {
  const labelMap: Record<GoalProjectionStatus, string> = {
    COMPLETED: 'COMPLETED',
    ON_TRACK: 'ON TRACK',
    BEHIND: 'BEHIND',
    NO_CONTRIBUTION: 'NO CONTRIBUTION',
  };
  const toneMap: Record<GoalProjectionStatus, BadgeTone> = {
    COMPLETED: 'emerald',
    ON_TRACK: 'sky',
    BEHIND: 'amber',
    NO_CONTRIBUTION: 'slate',
  };
  return <Badge tone={toneMap[status]}>{labelMap[status]}</Badge>;
}
