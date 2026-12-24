import { CalendarDays, CreditCard, Layers, Receipt } from 'lucide-react';
import type {
  MonthlyInvoiceAggregateStatus,
  MonthlyInvoiceCardEntry,
  MonthlyInvoiceSummary,
} from '../../api/types';
import {
  Badge,
  InstallmentStatusBadge,
  StatementStatusBadge,
  type BadgeTone,
} from '../../components/Badge';
import { CARD_SKIN_THEMES, resolveCardSkin } from '../../components/GraphicalCreditCard';
import { Modal } from '../../components/Modal';
import { MoneyAmount } from '../../components/MoneyAmount';
import { useI18n } from '../../i18n/I18nContext';
import { computePercentInt } from '../../lib/money';

export function invoiceStatusTone(status: MonthlyInvoiceAggregateStatus): BadgeTone {
  switch (status) {
    case 'OPEN':
      return 'orange';
    case 'PARTIAL':
      return 'amber';
    case 'OVERDUE':
      return 'danger';
    case 'PAID':
      return 'warm';
    case 'CLOSED':
    case 'FUTURE':
    case 'EMPTY':
      return 'neutral';
  }
}

export interface InvoiceDetailModalProps {
  invoice: MonthlyInvoiceSummary | null;
  currency: string;
  canWrite: boolean;
  onClose: () => void;
  onPayCardStatement: (cardEntry: MonthlyInvoiceCardEntry, month: string) => void;
}

export function InvoiceDetailModal({
  invoice,
  currency,
  canWrite,
  onClose,
  onPayCardStatement,
}: InvoiceDetailModalProps) {
  const { t, formatDate, formatMonthLabel } = useI18n();

  if (!invoice) {
    return null;
  }

  const paidPct =
    invoice.total_cents > 0
      ? Math.min(100, computePercentInt(invoice.paid_cents, invoice.total_cents))
      : 0;

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={t.cardsPhase3b.invoiceModalTitle(formatMonthLabel(invoice.month))}
      subtitle={t.cardsPhase3b.invoiceModalSubtitle(
        invoice.per_card.length,
        invoice.installment_items.length,
      )}
      maxWidthClass="max-w-2xl"
    >
      <div className="space-y-5">
        {/* Status & Summary Strip */}
        <div className="qg-well space-y-3 rounded-2xl p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Badge tone={invoiceStatusTone(invoice.status)}>
              {t.enums.invoiceStatus[invoice.status]}
            </Badge>
            {invoice.earliest_due_date ? (
              <span className="inline-flex items-center gap-1 font-num text-xs text-[#64748B]">
                <CalendarDays className="h-3.5 w-3.5 text-[#FF5500]" />
                <span>{t.cardsPhase3b.earliestDueLabel(formatDate(invoice.earliest_due_date))}</span>
              </span>
            ) : null}
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div>
              <p className="text-[11px] text-[#64748B]">{t.cardsPhase3b.invoiceSummaryTotal}</p>
              <div className="font-display mt-0.5 text-base font-bold text-[#111317]">
                <MoneyAmount cents={invoice.total_cents} currency={currency} />
              </div>
            </div>
            <div>
              <p className="text-[11px] text-[#64748B]">{t.cardsPhase3b.invoiceSummaryPaid}</p>
              <div className="font-display mt-0.5 text-base font-bold text-[#475569]">
                <MoneyAmount cents={invoice.paid_cents} currency={currency} />
              </div>
            </div>
            <div className="text-right">
              <p className="text-[11px] text-[#64748B]">
                {t.cardsPhase3b.invoiceSummaryRemaining}
              </p>
              <div className="font-display mt-0.5 text-base font-bold text-[#D9480F]">
                <MoneyAmount cents={invoice.remaining_cents} currency={currency} />
              </div>
            </div>
          </div>

          {invoice.total_cents > 0 ? (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#E2E8F0]">
              <div
                className="h-full rounded-full bg-[#FF5500] transition-all"
                style={{ width: `${paidPct}%` }}
              />
            </div>
          ) : null}
        </div>

        {/* Per-Card Statement Breakdown */}
        {invoice.per_card.length > 0 ? (
          <section className="space-y-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[#111317]">
              <CreditCard className="h-3.5 w-3.5 text-[#FF5500]" />
              <h3>{t.cardsPhase3b.perCardBreakdownTitle}</h3>
            </div>
            <div className="space-y-2">
              {invoice.per_card.map((entry) => {
                const skinSwatch = CARD_SKIN_THEMES[resolveCardSkin(entry.skin)].swatchColor;
                const canPay =
                  canWrite && entry.remaining_cents > 0 && entry.status !== 'PAID';

                return (
                  <div
                    key={entry.statement_id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#E2E8F0] bg-white px-3.5 py-3"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span
                        aria-hidden="true"
                        className="h-4 w-6 shrink-0 rounded-sm border border-[#E2E8F0]"
                        style={{ backgroundColor: skinSwatch }}
                      />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="truncate text-xs font-semibold text-[#111317]">
                            {entry.card_name}
                          </p>
                          {entry.last_four ? (
                            <span className="font-num text-[11px] text-[#64748B]">
                              •••• {entry.last_four}
                            </span>
                          ) : null}
                          <StatementStatusBadge status={entry.status} />
                        </div>
                        <p className="font-num mt-0.5 text-[11px] text-[#64748B]">
                          {t.cards.closesOn(formatDate(entry.closing_date))} ·{' '}
                          {t.cards.dueOn(formatDate(entry.due_date))}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-3">
                      <div className="text-right text-xs">
                        <div className="font-semibold text-[#111317]">
                          <MoneyAmount cents={entry.total_cents} currency={currency} />
                        </div>
                        {entry.remaining_cents > 0 ? (
                          <div className="text-[11px] font-semibold text-[#D9480F]">
                            {t.cards.remainingLabel}:{' '}
                            <MoneyAmount cents={entry.remaining_cents} currency={currency} />
                          </div>
                        ) : null}
                      </div>

                      {canPay ? (
                        <button
                          type="button"
                          onClick={() => onPayCardStatement(entry, invoice.month)}
                          className="rounded-lg bg-[#FF5500] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#E64D00]"
                        >
                          {t.cardsPhase3b.payCardInvoiceCta}
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}

        {/* Itemized Installment & Purchase Items */}
        <section className="space-y-2.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[#111317]">
            <Layers className="h-3.5 w-3.5 text-[#FF5500]" />
            <h3>{t.cardsPhase3b.itemizedChargesTitle}</h3>
          </div>

          {invoice.installment_items.length === 0 ? (
            <div className="qg-well flex flex-col items-center justify-center rounded-xl px-4 py-8 text-center text-xs text-[#64748B]">
              <Receipt className="mb-1.5 h-5 w-5 text-[#94A3B8]" />
              <p>{t.cardsPhase3b.noItemsInInvoice}</p>
            </div>
          ) : (
            <div className="max-h-[300px] overflow-auto rounded-xl border border-[#E2E8F0] bg-white">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="sticky top-0 z-10 border-b border-[#E2E8F0] bg-[#F9FAFC] text-[11px] font-semibold text-[#64748B]">
                  <tr>
                    <th className="px-3.5 py-2.5">{t.cards.colPurchase}</th>
                    <th className="px-3.5 py-2.5">{t.cards.colProgress}</th>
                    <th className="px-3.5 py-2.5 text-right">{t.cards.colMonthly}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F1F5F9]">
                  {invoice.installment_items.map((item) => (
                    <tr key={item.id} className="hover:bg-[#F9FAFC]">
                      <td className="px-3.5 py-2.5">
                        <p className="font-semibold text-[#111317]">{item.description}</p>
                        <p className="font-num mt-0.5 text-[11px] text-[#64748B]">
                          {item.card_name} · {formatDate(item.purchase_date)}
                        </p>
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5">
                        <div className="flex items-center gap-1.5">
                          <span className="font-num rounded-full border border-[#FFD8BF] bg-[#FFF0E6] px-2 py-0.5 text-[11px] font-semibold text-[#D9480F]">
                            {item.installment_number}/{item.total_installments}
                          </span>
                          <InstallmentStatusBadge status={item.status} />
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-semibold text-[#111317]">
                        <MoneyAmount cents={item.amount_cents} currency={currency} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </Modal>
  );
}
