import {
  ArrowLeftRight,
  ArrowRight,
  CheckCircle2,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { useState } from 'react';
import type {
  InternalTransferAction,
  InternalTransferItem,
  ListInternalTransfersResponse,
} from '../../api/types';
import { Badge } from '../../components/Badge';
import { MoneyAmount } from '../../components/MoneyAmount';
import { usePrivacy } from '../../context/PrivacyContext';
import { useI18n } from '../../i18n/I18nContext';
import { extractIsoDate, transferStatusTone } from './helpers';

export interface TransfersPanelProps {
  transfersData: ListInternalTransfersResponse | null;
  currency: string;
  includeDismissed: boolean;
  onToggleIncludeDismissed: (next: boolean) => void;
  canWrite: boolean;
  onActionTransfer: (
    item: InternalTransferItem,
    action: InternalTransferAction,
  ) => Promise<void>;
}

export function TransfersPanel({
  transfersData,
  currency,
  includeDismissed,
  onToggleIncludeDismissed,
  canWrite,
  onActionTransfer,
}: TransfersPanelProps) {
  const { isPrivacyMasked } = usePrivacy();
  const { t, formatCurrency, formatDate, formatPercentFromBps } = useI18n();

  const [busyKey, setBusyKey] = useState<string | null>(null);

  const transfers = transfersData?.transfers ?? [];
  const pending = transfers.filter((item) => item.status === 'SUGGESTED');
  const confirmed = transfers.filter((item) => item.status === 'CONFIRMED');
  const dismissed = transfers.filter((item) => item.status === 'DISMISSED');

  const handleAction = async (
    item: InternalTransferItem,
    action: InternalTransferAction,
  ) => {
    if (!canWrite || busyKey) {
      return;
    }
    const key = `${item.id}:${action}`;
    setBusyKey(key);
    try {
      await onActionTransfer(item, action);
    } finally {
      setBusyKey(null);
    }
  };

  const dedupVolumeText = formatCurrency(
    transfersData?.deduplicated_volume_cents ?? 0,
    currency,
    { masked: isPrivacyMasked },
  );

  return (
    <section
      id="intelligence-transfers"
      className="qg-card rounded-2xl p-6"
    >
      {/* Header */}
      <div className="mb-5 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
              <ArrowLeftRight className="h-4 w-4" />
            </div>
            <h2 className="font-display text-base font-semibold text-[#111317]">
              {t.intelligence.transfersTitle}
            </h2>
            {transfersData && transfersData.deduplicated_volume_cents > 0 ? (
              <Badge tone="orange" className="font-num">
                {t.intelligence.transfersDeduplicatedBadge(dedupVolumeText)}
              </Badge>
            ) : null}
          </div>
          <p className="mt-1.5 text-xs text-[#64748B]">
            {t.intelligence.transfersSubtitle}
          </p>
        </div>

        <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-[#475569] select-none">
          <input
            type="checkbox"
            checked={includeDismissed}
            onChange={(e) => onToggleIncludeDismissed(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-[#CBD5E1] accent-[#FF5500]"
          />
          <span>{t.intelligence.transfersShowDismissed}</span>
        </label>
      </div>

      {transfers.length === 0 ? (
        <div className="qg-well flex flex-col items-center justify-center rounded-xl px-6 py-10 text-center">
          <ArrowLeftRight className="mb-2.5 h-6 w-6 text-[#94A3B8]" />
          <p className="max-w-lg text-xs leading-relaxed text-[#64748B]">
            {t.intelligence.transfersEmptyAll}
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Pending Suggestions */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                {t.intelligence.transfersPendingHeading(pending.length)}
              </h3>
            </div>

            {pending.length === 0 ? (
              <div className="qg-well rounded-xl px-4 py-4 text-xs text-[#64748B]">
                {t.intelligence.transfersEmptyPending}
              </div>
            ) : (
              <div className="space-y-3">
                {pending.map((item) => {
                  const confirming = busyKey === `${item.id}:CONFIRM`;
                  const dismissing = busyKey === `${item.id}:DISMISS`;
                  const anyBusy = busyKey !== null;
                  const confidenceText = formatPercentFromBps(item.match_confidence_bps, {
                    trimTrailingZeros: true,
                  });

                  return (
                    <div
                      key={item.id}
                      className="rounded-xl border border-[#FFD8BF] bg-[#FFF0E6]/35 p-4 transition-colors"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-4">
                        <div className="min-w-0 flex-1 space-y-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-sm font-semibold text-[#111317]">
                              {item.outflow_account_name}
                            </span>
                            <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[#FF5500]" />
                            <span className="truncate text-sm font-semibold text-[#111317]">
                              {item.inflow_account_name}
                            </span>
                            <Badge tone="orange" className="font-num">
                              {t.intelligence.transferConfidenceBadge(confidenceText)}
                            </Badge>
                            <Badge tone={transferStatusTone(item.status)}>
                              {t.intelligence.transferStatus[item.status]}
                            </Badge>
                          </div>

                          <div className="grid gap-1.5 text-xs text-[#475569] sm:grid-cols-2">
                            <p className="truncate">
                              <span className="text-[#64748B]">− </span>
                              {item.outflow_description}
                            </p>
                            <p className="truncate">
                              <span className="text-[#64748B]">+ </span>
                              {item.inflow_description}
                            </p>
                          </div>

                          <p className="font-num text-[11px] text-[#64748B]">
                            {formatDate(item.transfer_date)}
                          </p>
                        </div>

                        <div className="flex flex-col items-end gap-2.5">
                          <div className="font-display text-base font-bold text-[#111317]">
                            <MoneyAmount cents={item.amount_cents} currency={item.currency} />
                          </div>

                          {canWrite ? (
                            <div className="flex flex-wrap items-center justify-end gap-2">
                              <button
                                type="button"
                                disabled={anyBusy}
                                onClick={() => void handleAction(item, 'CONFIRM')}
                                className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:opacity-50"
                              >
                                <CheckCircle2 className="h-3.5 w-3.5" />
                                <span>
                                  {confirming
                                    ? t.intelligence.transferConfirmingCta
                                    : t.intelligence.transferConfirmCta}
                                </span>
                              </button>
                              <button
                                type="button"
                                disabled={anyBusy}
                                onClick={() => void handleAction(item, 'DISMISS')}
                                className="inline-flex items-center gap-1 rounded-xl border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs font-semibold text-[#475569] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-50"
                              >
                                <XCircle className="h-3.5 w-3.5" />
                                <span>
                                  {dismissing
                                    ? t.intelligence.transferDismissingCta
                                    : t.intelligence.transferDismissCta}
                                </span>
                              </button>
                            </div>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Confirmed History */}
          {confirmed.length > 0 ? (
            <div className="space-y-2.5">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                {t.intelligence.transfersConfirmedHeading(confirmed.length)}
              </h3>
              <div className="divide-y divide-[#F1F5F9] rounded-xl border border-[#E2E8F0] bg-white">
                {confirmed.map((item) => {
                  const confirmedIso = extractIsoDate(item.confirmed_at);
                  return (
                    <div
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-[#111317]">
                            {item.outflow_account_name}
                          </span>
                          <ArrowRight className="h-3 w-3 text-[#FF5500]" />
                          <span className="font-semibold text-[#111317]">
                            {item.inflow_account_name}
                          </span>
                          <Badge tone={transferStatusTone(item.status)}>
                            {t.intelligence.transferStatus[item.status]}
                          </Badge>
                        </div>
                        <p className="mt-0.5 truncate text-[11px] text-[#64748B]">
                          <span className="font-num">{formatDate(item.transfer_date)}</span>
                          {' · '}
                          {item.outflow_description}
                          {confirmedIso
                            ? ` · ${t.intelligence.transferConfirmedAt(formatDate(confirmedIso))}`
                            : ''}
                        </p>
                      </div>
                      <div className="shrink-0 font-semibold text-[#111317]">
                        <MoneyAmount cents={item.amount_cents} currency={item.currency} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* Dismissed History (optional) */}
          {includeDismissed && dismissed.length > 0 ? (
            <div className="space-y-2.5">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-[#64748B]">
                {t.intelligence.transfersDismissedHeading(dismissed.length)}
              </h3>
              <div className="divide-y divide-[#F1F5F9] rounded-xl border border-[#E2E8F0] bg-[#F9FAFC]">
                {dismissed.map((item) => {
                  const confirming = busyKey === `${item.id}:CONFIRM`;
                  return (
                    <div
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-[#475569]">
                            {item.outflow_account_name}
                          </span>
                          <ArrowRight className="h-3 w-3 text-[#94A3B8]" />
                          <span className="font-medium text-[#475569]">
                            {item.inflow_account_name}
                          </span>
                          <Badge tone="neutral">
                            {t.intelligence.transferStatus[item.status]}
                          </Badge>
                        </div>
                        <p className="mt-0.5 truncate text-[11px] text-[#64748B]">
                          <span className="font-num">{formatDate(item.transfer_date)}</span>
                          {' · '}
                          {item.outflow_description}
                        </p>
                      </div>

                      <div className="flex items-center gap-3">
                        <MoneyAmount
                          cents={item.amount_cents}
                          currency={item.currency}
                          className="font-semibold text-[#475569]"
                        />
                        {canWrite ? (
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => void handleAction(item, 'CONFIRM')}
                            className="rounded-lg border border-[#FFD8BF] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#D9480F] transition-colors hover:bg-[#FFF0E6] disabled:opacity-50"
                          >
                            {confirming
                              ? t.intelligence.transferConfirmingCta
                              : t.intelligence.transferConfirmCta}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      )}

      <div className="mt-4 flex items-start gap-2 text-[11px] text-[#64748B]">
        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#94A3B8]" />
        <span>{t.intelligence.transferImmutableNote}</span>
      </div>
    </section>
  );
}
