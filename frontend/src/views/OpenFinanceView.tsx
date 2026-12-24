import {
  Activity,
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CreditCard,
  Landmark,
  Link2,
  PiggyBank,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  Sparkles,
  TrendingUp,
  Wallet,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import type {
  AllocationBucketItem,
  ListOpenFinanceConnectionsResponse,
  NoteItem,
  OpenFinanceConnection,
  OpenFinanceExternalAccountType,
  OpenFinanceInstitution,
  OpenFinanceLinkedAccount,
  OpenFinanceProviderInfo,
  OpenFinanceSyncEvent,
} from '../api/types';
import { Badge, VisibilityBadge } from '../components/Badge';
import { ConfirmDeleteModal } from '../components/ConfirmDeleteModal';
import { MoneyAmount } from '../components/MoneyAmount';
import { useAuth } from '../context/AuthContext';
import { useI18n } from '../i18n/I18nContext';
import {
  ConnectBankModal,
  type ConnectBankSessionState,
} from './open-finance/ConnectBankModal';
import {
  consentHealthBadgeTone,
  extractIsoDatePart,
  formatIsoDateTime,
  formatYieldCdiPercent,
  getInstitutionBadgeClasses,
  getInstitutionMonogram,
  syncEventStatusTone,
} from './open-finance/helpers';
import { ReserveMappingModal } from './open-finance/ReserveMappingModal';

interface ReserveRowItem {
  account: OpenFinanceLinkedAccount;
  connection: OpenFinanceConnection;
}

function LinkedAccountIcon({ type }: { type: OpenFinanceExternalAccountType }) {
  switch (type) {
    case 'CREDIT_CARD':
      return <CreditCard className="h-4 w-4 text-[#64748B]" />;
    case 'RESERVE_BOX':
      return <PiggyBank className="h-4 w-4 text-[#FF5500]" />;
    case 'INVESTMENT':
      return <TrendingUp className="h-4 w-4 text-[#D9480F]" />;
    case 'SAVINGS':
      return <Wallet className="h-4 w-4 text-[#64748B]" />;
    case 'CHECKING':
    default:
      return <Landmark className="h-4 w-4 text-[#64748B]" />;
  }
}

export function OpenFinanceView() {
  const { activeWorkspace, canWrite } = useAuth();
  const { locale, t, formatDate, formatApiError } = useI18n();

  const [providers, setProviders] = useState<OpenFinanceProviderInfo[]>([]);
  const [institutions, setInstitutions] = useState<OpenFinanceInstitution[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(true);

  const [connectionsData, setConnectionsData] =
    useState<ListOpenFinanceConnectionsResponse | null>(null);
  const [events, setEvents] = useState<OpenFinanceSyncEvent[]>([]);
  const [buckets, setBuckets] = useState<AllocationBucketItem[]>([]);
  const [planNotes, setPlanNotes] = useState<NoteItem[]>([]);

  const [includeRevoked, setIncludeRevoked] = useState(false);
  const [eventsExpanded, setEventsExpanded] = useState(false);

  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const [syncingConnId, setSyncingConnId] = useState<string | null>(null);
  const [renewingConnId, setRenewingConnId] = useState<string | null>(null);

  // Modals
  const [connectModalOpen, setConnectModalOpen] = useState(false);
  const [renewSession, setRenewSession] = useState<ConnectBankSessionState | null>(null);

  const [mappingTarget, setMappingTarget] = useState<ReserveRowItem | null>(null);

  const [revokeTarget, setRevokeTarget] = useState<OpenFinanceConnection | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  // Auto-dismiss success toast after 7 seconds
  useEffect(() => {
    if (!toastMsg) {
      return undefined;
    }
    const timer = window.setTimeout(() => setToastMsg(null), 7_000);
    return () => window.clearTimeout(timer);
  }, [toastMsg]);

  const loadData = useCallback(async () => {
    if (!activeWorkspace) {
      return;
    }
    setLoading(true);
    setLoadingCatalog(true);
    setErrorMsg(null);
    try {
      const [
        catalogRes,
        connectionsRes,
        eventsRes,
        bucketsRes,
        notesRes,
      ] = await Promise.allSettled([
        api.listOpenFinanceInstitutions(),
        api.listOpenFinanceConnections({
          workspace_id: activeWorkspace.id,
          include_revoked: includeRevoked,
        }),
        api.listOpenFinanceEvents({
          workspace_id: activeWorkspace.id,
          limit: 25,
        }),
        api.listBuckets({ workspace_id: activeWorkspace.id }),
        api.listNotes({
          workspace_id: activeWorkspace.id,
          source_type: 'plan',
          limit: 100,
        }),
      ]);

      if (catalogRes.status === 'fulfilled') {
        setProviders(catalogRes.value.providers);
        setInstitutions(catalogRes.value.institutions);
      }

      if (connectionsRes.status === 'fulfilled') {
        setConnectionsData(connectionsRes.value);
      } else {
        setErrorMsg(formatApiError(connectionsRes.reason));
      }

      if (eventsRes.status === 'fulfilled') {
        setEvents(eventsRes.value.events);
      }

      if (bucketsRes.status === 'fulfilled') {
        setBuckets(bucketsRes.value.buckets);
      }

      if (notesRes.status === 'fulfilled') {
        setPlanNotes(notesRes.value.items);
      }
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoading(false);
      setLoadingCatalog(false);
    }
  }, [activeWorkspace, includeRevoked, formatApiError]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const bucketById = useMemo(() => {
    const map = new Map<string, AllocationBucketItem>();
    for (const b of buckets) {
      map.set(b.id, b);
    }
    return map;
  }, [buckets]);

  const planNoteById = useMemo(() => {
    const map = new Map<string, NoteItem>();
    for (const n of planNotes) {
      map.set(n.id, n);
    }
    return map;
  }, [planNotes]);

  const institutionShortByCode = useMemo(() => {
    const map = new Map<string, string>();
    for (const inst of institutions) {
      map.set(inst.code, inst.short_code);
    }
    return map;
  }, [institutions]);

  const connections = useMemo(
    () => connectionsData?.connections ?? [],
    [connectionsData],
  );

  const connectionById = useMemo(() => {
    const map = new Map<string, OpenFinanceConnection>();
    for (const conn of connections) {
      map.set(conn.id, conn);
    }
    return map;
  }, [connections]);

  // All detected reserve boxes / Caixinhas across active (non-revoked) connections
  const reserveItems = useMemo<ReserveRowItem[]>(() => {
    const list: ReserveRowItem[] = [];
    for (const conn of connections) {
      if (conn.status === 'REVOKED') {
        continue;
      }
      for (const acct of conn.linked_accounts) {
        if (acct.is_reserve_box || acct.external_type === 'RESERVE_BOX') {
          list.push({ account: acct, connection: conn });
        }
      }
    }
    return list;
  }, [connections]);

  const handleSyncConnection = async (conn: OpenFinanceConnection) => {
    if (!canWrite || syncingConnId) {
      return;
    }
    setErrorMsg(null);
    setSyncingConnId(conn.id);
    try {
      const res = await api.syncOpenFinanceConnection(conn.id);
      const s = res.sync_summary;
      setToastMsg(
        t.openFinance.syncSuccessToast(
          s.accounts_updated,
          s.reserves_updated,
          s.transactions_ingested,
          s.transactions_deduplicated,
        ),
      );
      await loadData();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setSyncingConnId(null);
    }
  };

  const handleRenewConnection = async (conn: OpenFinanceConnection) => {
    if (!canWrite || renewingConnId) {
      return;
    }
    setErrorMsg(null);
    setRenewingConnId(conn.id);
    try {
      // Triggers StepUpModal transparently via client.ts interceptor when stale
      const res = await api.renewOpenFinanceConnection(conn.id, { consent_days: 365 });
      setRenewSession({
        connection: res.connection,
        connect_token: res.connect_token,
        widget_url: res.widget_url,
        expires_in: res.expires_in,
        sandbox_item_id: res.sandbox_item_id,
        consent_days: 365,
        isRenewal: true,
      });
      setConnectModalOpen(true);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setRenewingConnId(null);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokeTarget) {
      return;
    }
    setRevokeError(null);
    setRevoking(true);
    try {
      // Triggers StepUpModal transparently via client.ts interceptor when stale
      await api.revokeOpenFinanceConnection(revokeTarget.id);
      const name = revokeTarget.institution_name;
      setRevokeTarget(null);
      setToastMsg(t.openFinance.revokeSuccessToast(name));
      await loadData();
    } catch (err) {
      setRevokeError(formatApiError(err));
    } finally {
      setRevoking(false);
    }
  };

  const handleReserveMappingSaved = async (updated: OpenFinanceLinkedAccount) => {
    setToastMsg(t.openFinance.mappingSavedToast(updated.product_name));
    await loadData();
  };

  if (!activeWorkspace) {
    return null;
  }

  const defaultCurrency = activeWorkspace.default_currency || 'BRL';
  const summary = connectionsData?.summary ?? {
    connected_count: 0,
    expiring_soon_count: 0,
    total_bank_balance_cents: 0,
    total_reserves_cents: 0,
    mapped_reserves_count: 0,
  };

  const hasCriticalConsentIssue = connections.some(
    (c) =>
      c.status !== 'REVOKED' &&
      (c.consent_health === 'EXPIRED' || c.consent_health === 'REQUIRES_REAUTH'),
  );

  const overallHealthState = hasCriticalConsentIssue
    ? {
        tone: 'danger' as const,
        label: t.openFinance.healthSummaryAttention,
        detail: t.openFinance.healthDetailActionRequired,
      }
    : summary.expiring_soon_count > 0
      ? {
          tone: 'amber' as const,
          label: t.openFinance.healthSummaryExpiring(summary.expiring_soon_count),
          detail: t.openFinance.healthDetailRenewSoon,
        }
      : summary.connected_count > 0
        ? {
            tone: 'orange' as const,
            label: t.openFinance.healthSummaryHealthy,
            detail: t.openFinance.healthDetailAllGood,
          }
        : {
            tone: 'neutral' as const,
            label: t.openFinance.healthSummaryNone,
            detail: t.openFinance.healthDetailConnectFirst,
          };

  const translateErrorCode = useCallback(
    (code: string): string => {
      const mapped = t.errors[code as keyof typeof t.errors];
      return typeof mapped === 'string' ? mapped : code;
    },
    [t.errors],
  );

  const openNewConnectModal = () => {
    setRenewSession(null);
    setConnectModalOpen(true);
  };

  return (
    <div className="space-y-8">
      {/* Page Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-display text-2xl font-bold tracking-tight text-[#111317]">
            {t.openFinance.title}
          </h1>
          <p className="mt-0.5 text-xs text-[#64748B]">{t.openFinance.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadData()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#E2E8F0] bg-white px-3.5 py-2 text-xs font-semibold text-[#475569] transition-colors hover:bg-[#F9FAFC] hover:text-[#111317] disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{t.common.refresh}</span>
          </button>

          <button
            type="button"
            disabled={!canWrite}
            title={!canWrite ? t.openFinance.readOnlyConnectHint : undefined}
            onClick={openNewConnectModal}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t.openFinance.connectBankCta}</span>
          </button>
        </div>
      </div>

      {/* Read-only notice for VIEWER role */}
      {!canWrite ? (
        <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-800">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span>{t.openFinance.readOnlyConnectHint}</span>
        </div>
      ) : null}

      {/* Feedback Toast / Error Banners */}
      {toastMsg ? (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-4 py-3 text-xs font-medium text-[#9A3412]"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-[#D9480F]" />
            <span>{toastMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setToastMsg(null)}
            aria-label={t.iam.dismissBannerAria}
            className="rounded-lg p-1 opacity-75 transition-opacity hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}

      {errorMsg ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-[#FEF2F2] px-4 py-3 text-xs font-medium text-[#DC2626]"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            aria-label={t.iam.dismissBannerAria}
            className="rounded-lg p-1 opacity-75 transition-opacity hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}

      {/* 4 Calm KPI Cards */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {/* KPI 1: Connected Institutions */}
        <div className="qg-card rounded-2xl p-5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-[#64748B]">
              {t.openFinance.kpiConnectedTitle}
            </p>
            <div className="flex h-8 w-8 items-center justify-center rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] text-[#FF5500]">
              <Landmark className="h-4 w-4" />
            </div>
          </div>
          <p className="font-num mt-3 text-2xl font-bold tracking-tight text-[#111317]">
            {summary.connected_count}
          </p>
          <p className="mt-1 text-[11px] text-[#64748B]">
            {summary.connected_count > 0
              ? t.openFinance.kpiConnectedSub(summary.connected_count)
              : t.openFinance.kpiConnectedNone}
          </p>
        </div>

        {/* KPI 2: Aggregated Bank Balance */}
        <div className="qg-card rounded-2xl p-5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-[#64748B]">
              {t.openFinance.kpiBankBalanceTitle}
            </p>
            <div className="flex h-8 w-8 items-center justify-center rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] text-[#475569]">
              <Wallet className="h-4 w-4" />
            </div>
          </div>
          <p className="mt-3 text-2xl font-bold tracking-tight text-[#111317]">
            <MoneyAmount
              cents={summary.total_bank_balance_cents}
              currency={defaultCurrency}
            />
          </p>
          <p className="mt-1 text-[11px] text-[#64748B]">
            {t.openFinance.kpiBankBalanceSub}
          </p>
        </div>

        {/* KPI 3: Mapped Reserves / Caixinhas */}
        <div className="qg-card rounded-2xl p-5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-[#64748B]">
              {t.openFinance.kpiReservesTitle}
            </p>
            <div className="flex h-8 w-8 items-center justify-center rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] text-[#D9480F]">
              <PiggyBank className="h-4 w-4" />
            </div>
          </div>
          <p className="mt-3 text-2xl font-bold tracking-tight text-[#111317]">
            <MoneyAmount
              cents={summary.total_reserves_cents}
              currency={defaultCurrency}
            />
          </p>
          <p className="mt-1 text-[11px] text-[#64748B]">
            {t.openFinance.kpiReservesMappedSub(
              summary.mapped_reserves_count,
              reserveItems.length,
            )}
          </p>
        </div>

        {/* KPI 4: Consent Health */}
        <div className="qg-card rounded-2xl p-5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-[#64748B]">
              {t.openFinance.kpiConsentHealthTitle}
            </p>
            <div className="flex h-8 w-8 items-center justify-center rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] text-[#475569]">
              <ShieldCheck className="h-4 w-4" />
            </div>
          </div>
          <div className="mt-3">
            <Badge tone={overallHealthState.tone} className="px-3 py-1 text-xs font-semibold">
              {overallHealthState.label}
            </Badge>
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-[#64748B]">
            {overallHealthState.detail}
          </p>
        </div>
      </section>

      {/* Section 1: Connected Institutions & Consent Management */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-lg font-bold tracking-tight text-[#111317]">
              {t.openFinance.connectionsSectionTitle}
            </h2>
            <p className="mt-0.5 text-xs text-[#64748B]">
              {t.openFinance.connectionsSectionSubtitle}
            </p>
          </div>

          <label className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-[#E2E8F0] bg-white px-3 py-1.5 text-xs font-medium text-[#475569] transition-colors hover:bg-[#F9FAFC]">
            <input
              type="checkbox"
              checked={includeRevoked}
              onChange={(e) => setIncludeRevoked(e.target.checked)}
              className="h-3.5 w-3.5 accent-[#FF5500]"
            />
            <span>{t.openFinance.showRevokedToggle}</span>
          </label>
        </div>

        {loading && !connectionsData ? (
          <div className="qg-card rounded-2xl p-8 text-center text-xs text-[#64748B]">
            <RefreshCw className="mx-auto mb-2 h-5 w-5 animate-spin text-[#FF5500]" />
            {t.openFinance.loadingData}
          </div>
        ) : connections.length === 0 ? (
          <div className="qg-card flex flex-col items-center rounded-2xl px-6 py-10 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-[#FFD8BF] bg-[#FFF0E6] text-[#FF5500]">
              <Landmark className="h-6 w-6" />
            </div>
            <h3 className="font-display text-base font-semibold text-[#111317]">
              {t.openFinance.emptyConnectionsTitle}
            </h3>
            <p className="mt-1.5 max-w-lg text-xs leading-relaxed text-[#64748B]">
              {t.openFinance.emptyConnectionsBody}
            </p>
            <button
              type="button"
              disabled={!canWrite}
              title={!canWrite ? t.openFinance.readOnlyConnectHint : undefined}
              onClick={openNewConnectModal}
              className="mt-5 inline-flex items-center gap-2 rounded-xl bg-[#FF5500] px-4 py-2.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-4 w-4" />
              <span>{t.openFinance.emptyConnectionsCta}</span>
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {connections.map((conn) => {
              const isRevoked = conn.status === 'REVOKED';
              const isPending = conn.status === 'PENDING_CONSENT';
              const isSyncingThis = syncingConnId === conn.id;
              const isRenewingThis = renewingConnId === conn.id;
              const shortCode = institutionShortByCode.get(conn.institution_code);
              const expiryDateStr = conn.consent_expires_at
                ? formatDate(extractIsoDatePart(conn.consent_expires_at))
                : null;

              return (
                <article
                  key={conn.id}
                  className={`qg-card flex flex-col justify-between rounded-2xl p-5 ${
                    isRevoked ? 'opacity-80' : ''
                  }`}
                >
                  <div className="space-y-4">
                    {/* Card Header */}
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-start gap-3">
                        <div
                          className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border font-display text-xs font-bold ${getInstitutionBadgeClasses(conn.institution_code)}`}
                        >
                          {getInstitutionMonogram(conn.institution_code, shortCode)}
                        </div>
                        <div className="min-w-0">
                          <h3 className="truncate font-display text-base font-semibold text-[#111317]">
                            {conn.institution_name}
                          </h3>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5">
                            <Badge tone="neutral">
                              {t.openFinance.providerLabel[conn.provider]}
                            </Badge>
                            <VisibilityBadge visibility={conn.visibility} />
                          </div>
                        </div>
                      </div>

                      <Badge tone={consentHealthBadgeTone(conn.consent_health)}>
                        {t.openFinance.consentHealth[conn.consent_health]}
                      </Badge>
                    </div>

                    {/* Consent Expiry & Sync Metadata */}
                    <div className="rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] px-3.5 py-2.5 text-[11px] text-[#64748B]">
                      {isRevoked ? (
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium text-[#475569]">
                            {conn.revoked_at
                              ? t.openFinance.revokedOn(
                                  formatDate(extractIsoDatePart(conn.revoked_at)),
                                )
                              : t.openFinance.consentHealth.REVOKED}
                          </span>
                          {conn.revoke_reason ? (
                            <span>{t.openFinance.revokeReason[conn.revoke_reason]}</span>
                          ) : null}
                        </div>
                      ) : isPending ? (
                        <div className="flex items-center gap-2 text-amber-800">
                          <CalendarClock className="h-3.5 w-3.5 shrink-0" />
                          <span>{t.openFinance.pendingConsentNotice}</span>
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1.5">
                              <CalendarClock className="h-3.5 w-3.5 text-[#94A3B8]" />
                              {expiryDateStr
                                ? t.openFinance.consentExpiresOn(expiryDateStr)
                                : t.openFinance.connectionStatus[conn.status]}
                            </span>
                            {conn.days_until_expiry !== null ? (
                              <span
                                className={`font-num font-semibold ${
                                  conn.days_until_expiry <= 0
                                    ? 'text-[#DC2626]'
                                    : conn.days_until_expiry <= 30
                                      ? 'text-amber-800'
                                      : 'text-[#D9480F]'
                                }`}
                              >
                                {conn.days_until_expiry <= 0
                                  ? t.openFinance.expiredBadge
                                  : t.openFinance.daysRemainingBadge(
                                      conn.days_until_expiry,
                                    )}
                              </span>
                            ) : null}
                          </div>

                          <div className="flex items-center justify-between gap-2 border-t border-[#E2E8F0] pt-1.5">
                            <span>
                              {conn.last_synced_at
                                ? t.openFinance.lastSyncedAt(
                                    formatIsoDateTime(conn.last_synced_at, locale),
                                  )
                                : t.openFinance.neverSynced}
                            </span>
                            <span className="font-medium text-[#475569]">
                              {t.openFinance.linkedAccountsHeading(
                                conn.linked_accounts.length,
                              )}
                            </span>
                          </div>
                        </div>
                      )}
                    </div>

                    {conn.last_sync_error && !isRevoked ? (
                      <div className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3 py-2 text-[11px] text-[#DC2626]">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>{translateErrorCode(conn.last_sync_error)}</span>
                      </div>
                    ) : null}

                    {/* Linked Products List */}
                    <div className="space-y-2">
                      {conn.linked_accounts.length === 0 ? (
                        <p className="rounded-xl border border-dashed border-[#E2E8F0] px-3.5 py-3 text-center text-[11px] text-[#94A3B8]">
                          {t.openFinance.noLinkedAccountsYet}
                        </p>
                      ) : (
                        conn.linked_accounts.map((acct) => (
                          <div
                            key={acct.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E2E8F0] bg-white px-3.5 py-2.5"
                          >
                            <div className="flex min-w-0 items-center gap-2.5">
                              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#E2E8F0] bg-[#F9FAFC]">
                                <LinkedAccountIcon type={acct.external_type} />
                              </div>
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <p className="truncate text-xs font-semibold text-[#111317]">
                                    {acct.product_name}
                                  </p>
                                  {acct.mask ? (
                                    <span className="font-num shrink-0 text-[10px] text-[#94A3B8]">
                                      •••• {acct.mask}
                                    </span>
                                  ) : null}
                                </div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-[#64748B]">
                                  <span>
                                    {t.openFinance.externalAccountType[acct.external_type]}
                                  </span>
                                  {acct.yield_rate_bps !== null ? (
                                    <span className="font-num rounded-full border border-[#FFD8BF] bg-[#FFF0E6] px-1.5 py-0.2 font-semibold text-[#D9480F]">
                                      {t.openFinance.cdiYieldBadge(
                                        formatYieldCdiPercent(
                                          acct.yield_rate_bps,
                                          locale,
                                        ),
                                      )}
                                    </span>
                                  ) : null}
                                  {acct.statement_due_date ? (
                                    <span>
                                      ·{' '}
                                      {t.openFinance.dueDateInline(
                                        formatDate(
                                          extractIsoDatePart(acct.statement_due_date),
                                        ),
                                      )}
                                    </span>
                                  ) : null}
                                </div>
                              </div>
                            </div>

                            <div className="flex items-center gap-2.5 text-right">
                              <div>
                                <p className="text-xs font-bold text-[#111317]">
                                  <MoneyAmount
                                    cents={acct.external_balance_cents}
                                    currency={acct.currency}
                                  />
                                </p>
                                {acct.credit_limit_cents !== null ? (
                                  <p className="text-[10px] text-[#64748B]">
                                    {t.openFinance.creditLimitInline}{' '}
                                    <MoneyAmount
                                      cents={acct.credit_limit_cents}
                                      currency={acct.currency}
                                    />
                                  </p>
                                ) : null}
                              </div>

                              {(acct.is_reserve_box ||
                                acct.external_type === 'RESERVE_BOX') &&
                              !isRevoked ? (
                                <button
                                  type="button"
                                  disabled={!canWrite}
                                  title={
                                    !canWrite
                                      ? t.openFinance.readOnlyConnectHint
                                      : t.openFinance.mapReserveCta
                                  }
                                  onClick={() =>
                                    setMappingTarget({ account: acct, connection: conn })
                                  }
                                  className="rounded-lg border border-[#FFD8BF] bg-[#FFF0E6] p-1.5 text-[#D9480F] transition-colors hover:bg-[#FFE3D1] disabled:cursor-not-allowed disabled:opacity-45"
                                  aria-label={t.openFinance.mapReserveCta}
                                >
                                  <SlidersHorizontal className="h-3.5 w-3.5" />
                                </button>
                              ) : null}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>

                  {/* Card Actions */}
                  {!isRevoked ? (
                    <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[#E2E8F0] pt-4">
                      <div className="flex flex-wrap items-center gap-2">
                        {!isPending ? (
                          <button
                            type="button"
                            disabled={!canWrite || isSyncingThis || isRenewingThis}
                            title={
                              !canWrite ? t.openFinance.readOnlyConnectHint : undefined
                            }
                            onClick={() => void handleSyncConnection(conn)}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-3 py-1.5 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFE3D1] disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <RefreshCw
                              className={`h-3.5 w-3.5 ${isSyncingThis ? 'animate-spin' : ''}`}
                            />
                            <span>
                              {isSyncingThis
                                ? t.openFinance.syncingNowCta
                                : t.openFinance.syncNowCta}
                            </span>
                          </button>
                        ) : null}

                        <button
                          type="button"
                          disabled={!canWrite || isRenewingThis || isSyncingThis}
                          title={
                            !canWrite ? t.openFinance.readOnlyConnectHint : undefined
                          }
                          onClick={() => void handleRenewConnection(conn)}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-[#E2E8F0] bg-white px-3 py-1.5 text-xs font-semibold text-[#475569] transition-colors hover:bg-[#F9FAFC] hover:text-[#111317] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <RotateCcw
                            className={`h-3.5 w-3.5 ${isRenewingThis ? 'animate-spin' : ''}`}
                          />
                          <span>
                            {isRenewingThis
                              ? t.openFinance.renewingConsentCta
                              : isPending
                                ? t.openFinance.completeConsentCta
                                : t.openFinance.renewConsentCta}
                          </span>
                        </button>
                      </div>

                      <button
                        type="button"
                        disabled={!canWrite || isSyncingThis || isRenewingThis}
                        title={
                          !canWrite ? t.openFinance.readOnlyConnectHint : undefined
                        }
                        onClick={() => {
                          setRevokeError(null);
                          setRevokeTarget(conn);
                        }}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-red-200 bg-[#FEF2F2] px-3 py-1.5 text-xs font-semibold text-[#DC2626] transition-colors hover:bg-red-100/70 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <ShieldOff className="h-3.5 w-3.5" />
                        <span>{t.openFinance.revokeConsentCta}</span>
                      </button>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 2: Dedicated Caixinhas & Reservas Automáticas Panel */}
      <section className="space-y-4">
        <div>
          <h2 className="font-display text-lg font-bold tracking-tight text-[#111317]">
            {t.openFinance.reservesSectionTitle}
          </h2>
          <p className="mt-0.5 text-xs text-[#64748B]">
            {t.openFinance.reservesSectionSubtitle}
          </p>
        </div>

        {reserveItems.length === 0 ? (
          <div className="qg-card flex flex-col items-center rounded-2xl px-6 py-8 text-center">
            <div className="mb-2.5 flex h-11 w-11 items-center justify-center rounded-2xl border border-[#E2E8F0] bg-[#F1F5F9] text-[#64748B]">
              <PiggyBank className="h-5 w-5" />
            </div>
            <h3 className="font-display text-sm font-semibold text-[#111317]">
              {t.openFinance.emptyReservesTitle}
            </h3>
            <p className="mt-1 max-w-lg text-xs leading-relaxed text-[#64748B]">
              {t.openFinance.emptyReservesBody}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {reserveItems.map(({ account, connection }) => {
              const mappedBucket = account.mapped_bucket_id
                ? bucketById.get(account.mapped_bucket_id)
                : undefined;
              const mappedNote = account.mapped_plan_note_id
                ? planNoteById.get(account.mapped_plan_note_id)
                : undefined;
              const isMapped = Boolean(
                account.mapped_bucket_id ||
                  account.mapped_plan_horizon ||
                  account.mapped_plan_note_id,
              );
              const shortCode = institutionShortByCode.get(connection.institution_code);
              const recBucketLabel = account.recommended_bucket_category
                ? t.enums.bucketCategory[account.recommended_bucket_category]
                : null;
              const recHorizonLabel = account.recommended_plan_horizon
                ? t.enums.noteHorizonShort[account.recommended_plan_horizon]
                : null;

              return (
                <div
                  key={account.id}
                  className="qg-card flex flex-col justify-between rounded-2xl p-5"
                >
                  <div className="space-y-3.5">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-start gap-3">
                        <div
                          className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border font-display text-[11px] font-bold ${getInstitutionBadgeClasses(connection.institution_code)}`}
                        >
                          {getInstitutionMonogram(connection.institution_code, shortCode)}
                        </div>
                        <div className="min-w-0">
                          <h3 className="truncate font-display text-sm font-semibold text-[#111317]">
                            {account.product_name}
                          </h3>
                          <p className="mt-0.5 text-[11px] text-[#64748B]">
                            {connection.institution_name}
                            {account.mask ? ` · •••• ${account.mask}` : ''}
                          </p>
                        </div>
                      </div>

                      <div className="text-right">
                        <p className="text-base font-bold text-[#111317]">
                          <MoneyAmount
                            cents={account.external_balance_cents}
                            currency={account.currency}
                          />
                        </p>
                      </div>
                    </div>

                    {/* Yield, Liquidity & Auto-Sync Pills */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      {account.yield_rate_bps !== null ? (
                        <Badge tone="orange">
                          {t.openFinance.cdiYieldBadge(
                            formatYieldCdiPercent(account.yield_rate_bps, locale),
                          )}
                        </Badge>
                      ) : null}
                      {account.liquidity_type !== 'NONE' ? (
                        <Badge tone="warm">
                          {t.openFinance.liquidityType[account.liquidity_type]}
                        </Badge>
                      ) : null}
                      <Badge tone={account.auto_sync_enabled ? 'neutral' : 'amber'}>
                        {account.auto_sync_enabled
                          ? t.openFinance.autoSyncOnBadge
                          : t.openFinance.autoSyncOffBadge}
                      </Badge>
                    </div>

                    {/* Current Bucket & Plan Mapping Status */}
                    <div className="space-y-2 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[#64748B]">
                          {t.openFinance.mappedBucketLabel}
                        </span>
                        {mappedBucket ? (
                          <Badge tone="orange">{mappedBucket.name}</Badge>
                        ) : (
                          <span className="text-[11px] font-medium text-[#94A3B8]">
                            {t.openFinance.unmappedBucketLabel}
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E2E8F0] pt-2">
                        <span className="text-[#64748B]">
                          {t.openFinance.mappedPlanLabel}
                        </span>
                        {account.mapped_plan_horizon || mappedNote ? (
                          <div className="flex flex-wrap items-center justify-end gap-1.5">
                            {account.mapped_plan_horizon ? (
                              <Badge tone="graphite">
                                {t.enums.noteHorizonShort[account.mapped_plan_horizon]}
                              </Badge>
                            ) : null}
                            {mappedNote ? (
                              <span className="max-w-[180px] truncate text-[11px] font-semibold text-[#111317]">
                                {mappedNote.title}
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <span className="text-[11px] font-medium text-[#94A3B8]">
                            {t.openFinance.unmappedPlanLabel}
                          </span>
                        )}
                      </div>

                      {!isMapped && recBucketLabel && recHorizonLabel ? (
                        <div className="flex items-center gap-1.5 border-t border-[#E2E8F0] pt-2 text-[11px] font-medium text-[#D9480F]">
                          <Sparkles className="h-3.5 w-3.5 shrink-0" />
                          <span>
                            {t.openFinance.recommendedHint(
                              recBucketLabel,
                              recHorizonLabel,
                            )}
                          </span>
                        </div>
                      ) : null}
                    </div>
                  </div>

                  {/* Mapping CTA */}
                  <div className="mt-4 flex justify-end border-t border-[#E2E8F0] pt-3.5">
                    <button
                      type="button"
                      disabled={!canWrite}
                      title={!canWrite ? t.openFinance.readOnlyConnectHint : undefined}
                      onClick={() => setMappingTarget({ account, connection })}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-3.5 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFE3D1] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Link2 className="h-3.5 w-3.5" />
                      <span>
                        {isMapped
                          ? t.openFinance.editMappingCta
                          : t.openFinance.mapReserveCta}
                      </span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 3: Collapsible Recent Webhooks & Sync Events Feed */}
      <section className="qg-card overflow-hidden rounded-2xl">
        <button
          type="button"
          onClick={() => setEventsExpanded((prev) => !prev)}
          aria-expanded={eventsExpanded}
          aria-label={
            eventsExpanded
              ? t.openFinance.eventsCollapseAria
              : t.openFinance.eventsExpandAria
          }
          className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left transition-colors hover:bg-[#F9FAFC]"
        >
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] text-[#475569]">
              <Activity className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="font-display text-sm font-bold text-[#111317]">
                  {t.openFinance.eventsSectionTitle}
                </h2>
                <Badge tone="neutral">
                  {t.openFinance.eventsCountBadge(events.length)}
                </Badge>
              </div>
              <p className="mt-0.5 text-xs text-[#64748B]">
                {t.openFinance.eventsSectionSubtitle}
              </p>
            </div>
          </div>

          <div className="shrink-0 text-[#64748B]">
            {eventsExpanded ? (
              <ChevronUp className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </div>
        </button>

        {eventsExpanded ? (
          <div className="border-t border-[#E2E8F0] px-5 py-4">
            {events.length === 0 ? (
              <p className="py-4 text-center text-xs text-[#64748B]">
                {t.openFinance.eventsEmpty}
              </p>
            ) : (
              <div className="divide-y divide-[#F1F5F9]">
                {events.map((ev) => {
                  const conn = connectionById.get(ev.connection_id);
                  const eventTime = ev.processed_at ?? ev.received_at;
                  return (
                    <div
                      key={ev.id}
                      className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-[#111317]">
                            {t.openFinance.eventType[ev.event_type]}
                          </span>
                          <Badge tone={syncEventStatusTone(ev.status)}>
                            {t.openFinance.eventStatus[ev.status]}
                          </Badge>
                          <Badge tone="neutral">
                            {t.openFinance.providerShort[ev.provider]}
                          </Badge>
                          {conn ? (
                            <span className="text-[11px] font-medium text-[#64748B]">
                              {conn.institution_name}
                            </span>
                          ) : null}
                        </div>

                        <p className="font-num text-[11px] text-[#64748B]">
                          {t.openFinance.eventMetricsLine(
                            ev.transactions_ingested,
                            ev.transactions_deduplicated,
                            ev.accounts_updated,
                            ev.reserves_updated,
                          )}
                        </p>

                        {ev.error_code ? (
                          <p className="text-[11px] font-medium text-[#DC2626]">
                            {t.openFinance.eventErrorPrefix(
                              translateErrorCode(ev.error_code),
                            )}
                          </p>
                        ) : null}
                      </div>

                      <div className="font-num shrink-0 text-[11px] text-[#94A3B8]">
                        {formatIsoDateTime(eventTime, locale)}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : null}
      </section>

      {/* Modals */}
      <ConnectBankModal
        isOpen={connectModalOpen}
        onClose={() => {
          setConnectModalOpen(false);
          setRenewSession(null);
        }}
        workspaceId={activeWorkspace.id}
        workspaceType={activeWorkspace.type}
        providers={providers}
        institutions={institutions}
        loadingCatalog={loadingCatalog}
        initialSession={renewSession}
        onConnected={() => {
          void loadData();
        }}
      />

      <ReserveMappingModal
        isOpen={mappingTarget !== null}
        onClose={() => setMappingTarget(null)}
        workspaceId={activeWorkspace.id}
        linkedAccount={mappingTarget?.account ?? null}
        institutionName={mappingTarget?.connection.institution_name ?? ''}
        onSaved={(updated) => {
          void handleReserveMappingSaved(updated);
        }}
      />

      <ConfirmDeleteModal
        isOpen={revokeTarget !== null}
        onClose={() => {
          if (!revoking) {
            setRevokeTarget(null);
            setRevokeError(null);
          }
        }}
        onConfirm={handleConfirmRevoke}
        title={
          revokeTarget
            ? t.openFinance.confirmRevokeTitle(revokeTarget.institution_name)
            : ''
        }
        itemSummary={
          revokeTarget ? (
            <div className="flex items-center justify-between gap-2">
              <span>{revokeTarget.institution_name}</span>
              <Badge tone="neutral">
                {t.openFinance.providerLabel[revokeTarget.provider]}
              </Badge>
            </div>
          ) : undefined
        }
        impactWarning={t.openFinance.confirmRevokeImpact}
        errorMessage={revokeError}
        confirmLabel={t.openFinance.confirmRevokeCta}
        confirmBusyLabel={t.openFinance.confirmRevokingCta}
        isBusy={revoking}
      />
    </div>
  );
}
