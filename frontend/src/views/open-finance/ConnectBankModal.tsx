import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ExternalLink,
  Landmark,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import type {
  OpenFinanceConnection,
  OpenFinanceInstitution,
  OpenFinanceProvider,
  OpenFinanceProviderInfo,
  OpenFinanceSyncSummary,
  Visibility,
  WorkspaceType,
} from '../../api/types';
import { Badge } from '../../components/Badge';
import { useI18n } from '../../i18n/I18nContext';
import {
  getInstitutionBadgeClasses,
  getInstitutionMonogram,
  isSafeOpenFinanceWidgetUrl,
} from './helpers';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

const CONSENT_DAY_OPTIONS = [90, 180, 365] as const;

export interface ConnectBankSessionState {
  connection: OpenFinanceConnection;
  connect_token: string;
  widget_url: string;
  expires_in: number;
  sandbox_item_id: string | null;
  consent_days: number;
  isRenewal: boolean;
}

export interface ConnectBankModalProps {
  isOpen: boolean;
  onClose: () => void;
  workspaceId: string;
  workspaceType: WorkspaceType;
  providers: OpenFinanceProviderInfo[];
  institutions: OpenFinanceInstitution[];
  loadingCatalog: boolean;
  initialSession?: ConnectBankSessionState | null;
  onConnected: () => void;
}

type ModalStep = 1 | 2 | 3;

export function ConnectBankModal({
  isOpen,
  onClose,
  workspaceId,
  workspaceType,
  providers,
  institutions,
  loadingCatalog,
  initialSession = null,
  onConnected,
}: ConnectBankModalProps) {
  const { t, formatApiError } = useI18n();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  const [step, setStep] = useState<ModalStep>(1);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedInstitutionCode, setSelectedInstitutionCode] = useState<string>('');
  const [selectedProvider, setSelectedProvider] = useState<OpenFinanceProvider | ''>('');
  const [consentDays, setConsentDays] = useState<number>(365);
  const [visibility, setVisibility] = useState<Visibility>('PRIVATE');

  const [activeSession, setActiveSession] = useState<ConnectBankSessionState | null>(null);
  const [manualExternalItemId, setManualExternalItemId] = useState('');
  const [syncSummary, setSyncSummary] = useState<OpenFinanceSyncSummary | null>(null);

  const [starting, setStarting] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const configuredProviders = useMemo(
    () => providers.filter((p) => p.configured),
    [providers],
  );

  // Auto-select configured provider (prefer live regulated provider if configured, else sandbox)
  const defaultProvider = useMemo<OpenFinanceProvider | ''>(() => {
    const liveConfigured = configuredProviders.find((p) => !p.is_sandbox);
    if (liveConfigured) {
      return liveConfigured.provider;
    }
    const sandboxConfigured = configuredProviders.find((p) => p.is_sandbox);
    return sandboxConfigured?.provider ?? '';
  }, [configuredProviders]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setErrorMsg(null);
    setSyncSummary(null);
    setManualExternalItemId('');
    setSearchQuery('');
    setStarting(false);
    setCompleting(false);

    if (initialSession) {
      setActiveSession(initialSession);
      setConsentDays(initialSession.consent_days);
      setStep(2);
    } else {
      setActiveSession(null);
      setConsentDays(365);
      setVisibility('PRIVATE');
      setSelectedProvider(defaultProvider);
      setSelectedInstitutionCode(institutions[0]?.code ?? '');
      setStep(1);
    }
  }, [isOpen, initialSession, defaultProvider, institutions]);

  // Keep default provider & institution synced if catalog finishes loading while modal is open
  useEffect(() => {
    if (!isOpen || step !== 1) {
      return;
    }
    if (!selectedProvider && defaultProvider) {
      setSelectedProvider(defaultProvider);
    }
    if (!selectedInstitutionCode && institutions.length > 0) {
      setSelectedInstitutionCode(institutions[0]!.code);
    }
  }, [isOpen, step, selectedProvider, defaultProvider, selectedInstitutionCode, institutions]);

  const isBusy = starting || completing;

  const handleCloseSafe = useCallback(() => {
    if (isBusy) {
      return;
    }
    onClose();
  }, [isBusy, onClose]);

  // Accessible Esc + Tab focus trap (bubble phase so capture-phase StepUpModal takes Esc priority)
  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }

    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const frame = requestAnimationFrame(() => {
      closeBtnRef.current?.focus();
    });

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!isBusy) {
          e.preventDefault();
          handleCloseSafe();
        }
        return;
      }

      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null);

        if (focusables.length === 0) {
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;

        if (e.shiftKey) {
          if (
            document.activeElement === first ||
            !dialogRef.current.contains(document.activeElement)
          ) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', handleKeyDown);
      previouslyFocused?.focus();
    };
  }, [isOpen, isBusy, handleCloseSafe]);

  const filteredInstitutions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) {
      return institutions;
    }
    return institutions.filter(
      (inst) =>
        inst.name.toLowerCase().includes(q) ||
        inst.code.toLowerCase().includes(q) ||
        (inst.typical_reserve_product ?? '').toLowerCase().includes(q),
    );
  }, [institutions, searchQuery]);

  if (!isOpen) {
    return null;
  }

  const handleStartConnect = async (e: FormEvent) => {
    e.preventDefault();
    if (starting) {
      return;
    }
    setErrorMsg(null);

    if (!selectedInstitutionCode) {
      setErrorMsg(t.openFinance.errSelectInstitution);
      return;
    }
    if (!selectedProvider) {
      setErrorMsg(t.openFinance.noProvidersConfiguredError);
      return;
    }

    setStarting(true);
    try {
      const res = await api.startOpenFinanceConnect({
        workspace_id: workspaceId,
        institution_code: selectedInstitutionCode,
        provider: selectedProvider,
        visibility: workspaceType === 'FAMILY' ? visibility : 'PRIVATE',
        consent_days: consentDays,
      });

      setActiveSession({
        connection: res.connection,
        connect_token: res.connect_token,
        widget_url: res.widget_url,
        expires_in: res.expires_in,
        sandbox_item_id: res.sandbox_item_id,
        consent_days: consentDays,
        isRenewal: false,
      });
      setStep(2);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setStarting(false);
    }
  };

  const handleCompleteConnect = async (externalItemId: string) => {
    if (!activeSession || completing) {
      return;
    }
    const cleanId = externalItemId.trim();
    if (!cleanId) {
      setErrorMsg(t.openFinance.errExternalItemRequired);
      return;
    }

    setErrorMsg(null);
    setCompleting(true);
    try {
      const res = await api.completeOpenFinanceConnect(activeSession.connection.id, {
        external_item_id: cleanId,
        consent_days: activeSession.consent_days,
      });
      setActiveSession((prev) =>
        prev ? { ...prev, connection: res.connection } : prev,
      );
      setSyncSummary(res.sync_summary);
      setStep(3);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setCompleting(false);
    }
  };

  const handleManualLiveSubmit = (e: FormEvent) => {
    e.preventDefault();
    void handleCompleteConnect(manualExternalItemId);
  };

  const isRenewal = activeSession?.isRenewal === true;
  const widgetUrlSafe = activeSession
    ? isSafeOpenFinanceWidgetUrl(activeSession.widget_url)
    : false;
  const isSandboxStep2 =
    activeSession !== null &&
    activeSession.connection.provider === 'sandbox' &&
    typeof activeSession.sandbox_item_id === 'string' &&
    activeSession.sandbox_item_id.length > 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#111317]/35 p-4 backdrop-blur-[2px]"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isBusy) {
          handleCloseSafe();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="connect-bank-modal-title"
        className="qg-card-elevated qg-modal-enter flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[#E2E8F0] bg-white"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-[#E2E8F0] px-6 py-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] text-[#FF5500]">
              <Landmark className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h2
                id="connect-bank-modal-title"
                className="font-display text-base font-semibold text-[#111317]"
              >
                {isRenewal ? t.openFinance.renewModalTitle : t.openFinance.connectModalTitle}
              </h2>
              <p className="mt-0.5 text-xs text-[#64748B]">
                {isRenewal && activeSession
                  ? t.openFinance.renewModalSubtitle(activeSession.connection.institution_name)
                  : t.openFinance.connectModalSubtitle}
              </p>
            </div>
          </div>

          <button
            ref={closeBtnRef}
            type="button"
            disabled={isBusy}
            onClick={handleCloseSafe}
            aria-label={t.common.closeModalAria}
            className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Stepper */}
        <div className="flex items-center gap-2 border-b border-[#E2E8F0] bg-[#F9FAFC] px-6 py-2.5 text-[11px] font-medium">
          {(
            [
              { num: 1 as const, label: t.openFinance.step1Label },
              { num: 2 as const, label: t.openFinance.step2Label },
              { num: 3 as const, label: t.openFinance.step3Label },
            ] as const
          ).map((item) => {
            const active = step === item.num;
            const completed = step > item.num;
            return (
              <div
                key={item.num}
                className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 transition-colors ${
                  active
                    ? 'border border-[#FFD8BF] bg-[#FFF0E6] font-semibold text-[#D9480F]'
                    : completed
                      ? 'text-[#111317]'
                      : 'text-[#94A3B8]'
                }`}
              >
                {completed ? (
                  <CheckCircle2 className="h-3.5 w-3.5 text-[#FF5500]" />
                ) : null}
                <span>{item.label}</span>
              </div>
            );
          })}
        </div>

        {/* Body */}
        <div className="overflow-y-auto px-6 py-5">
          {/* Open Finance Zero-Password Trust Notice */}
          <div className="mb-5 flex items-start gap-3 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-4 py-3 text-xs">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#D9480F]" />
            <div className="min-w-0">
              <p className="font-semibold text-[#9A3412]">
                {t.openFinance.zeroPasswordNoticeTitle}
              </p>
              <p className="mt-0.5 leading-relaxed text-[#9A3412] opacity-90">
                {t.openFinance.zeroPasswordNoticeBody}
              </p>
            </div>
          </div>

          {errorMsg ? (
            <div
              role="alert"
              className="mb-4 flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#DC2626]"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          ) : null}

          {step === 1 ? (
            <form onSubmit={handleStartConnect} className="space-y-5">
              {/* Institution Search & Catalog Grid */}
              <div className="space-y-2.5">
                <label
                  htmlFor="open-finance-institution-search"
                  className="block text-xs font-semibold text-[#111317]"
                >
                  {t.openFinance.selectInstitutionLabel}
                </label>

                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[#94A3B8]" />
                  <input
                    id="open-finance-institution-search"
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t.openFinance.searchInstitutionPlaceholder}
                    className="qg-input w-full rounded-xl py-2 pr-3 pl-9 text-xs"
                  />
                </div>

                {loadingCatalog ? (
                  <div className="rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-6 text-center text-xs text-[#64748B]">
                    {t.openFinance.loadingInstitutions}
                  </div>
                ) : filteredInstitutions.length === 0 ? (
                  <div className="rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-6 text-center text-xs text-[#64748B]">
                    {t.openFinance.noInstitutionsMatching}
                  </div>
                ) : (
                  <div className="grid max-h-60 grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2">
                    {filteredInstitutions.map((inst) => {
                      const selected = selectedInstitutionCode === inst.code;
                      const products = inst.supported_products ?? [];
                      return (
                        <button
                          key={inst.code}
                          type="button"
                          onClick={() => setSelectedInstitutionCode(inst.code)}
                          aria-pressed={selected}
                          className={`flex items-start gap-3 rounded-xl border p-3 text-left transition-all ${
                            selected
                              ? 'border-[#FF5500] bg-[#FFF0E6]/60 ring-2 ring-[#FF5500]/15'
                              : 'border-[#E2E8F0] bg-white hover:border-[#CBD5E1] hover:bg-[#F9FAFC]'
                          }`}
                        >
                          <div
                            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border font-display text-[11px] font-bold ${getInstitutionBadgeClasses(inst.code)}`}
                          >
                            {getInstitutionMonogram(inst.code, inst.short_code)}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-xs font-semibold text-[#111317]">
                              {inst.name}
                            </p>
                            {inst.typical_reserve_product ? (
                              <p className="mt-0.5 truncate text-[11px] text-[#64748B]">
                                {t.openFinance.typicalReservePrefix(
                                  inst.typical_reserve_product,
                                )}
                              </p>
                            ) : null}
                            {products.length > 0 ? (
                              <div className="mt-1.5 flex flex-wrap gap-1">
                                {products.slice(0, 3).map((prod) => (
                                  <span
                                    key={prod}
                                    className="rounded-md border border-[#E2E8F0] bg-[#F9FAFC] px-1.5 py-0.5 text-[10px] font-medium text-[#64748B]"
                                  >
                                    {t.openFinance.externalAccountType[prod]}
                                  </span>
                                ))}
                              </div>
                            ) : null}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Consent Validity & Aggregator Provider */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <span className="block text-xs font-semibold text-[#111317]">
                    {t.openFinance.consentDurationLabel}
                  </span>
                  <div className="flex gap-2">
                    {CONSENT_DAY_OPTIONS.map((days) => {
                      const active = consentDays === days;
                      return (
                        <button
                          key={days}
                          type="button"
                          onClick={() => setConsentDays(days)}
                          aria-pressed={active}
                          className={`flex-1 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
                            active
                              ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                              : 'border-[#E2E8F0] bg-white text-[#475569] hover:bg-[#F9FAFC]'
                          }`}
                        >
                          {t.openFinance.consentDaysOption(days)}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-2">
                  <span className="block text-xs font-semibold text-[#111317]">
                    {t.openFinance.providerSelectLabel}
                  </span>
                  {configuredProviders.length === 0 ? (
                    <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                      {t.openFinance.noProvidersConfiguredError}
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {providers.map((prov) => {
                        const active = selectedProvider === prov.provider;
                        return (
                          <button
                            key={prov.provider}
                            type="button"
                            disabled={!prov.configured}
                            onClick={() => setSelectedProvider(prov.provider)}
                            aria-pressed={active}
                            className={`flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                              active
                                ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                                : 'border-[#E2E8F0] bg-white text-[#475569] hover:bg-[#F9FAFC]'
                            }`}
                          >
                            <span>{t.openFinance.providerShort[prov.provider]}</span>
                            {!prov.configured ? (
                              <span className="text-[10px] font-normal text-[#94A3B8]">
                                ({t.openFinance.providerUnconfiguredBadge})
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              {/* Visibility selector in Family workspaces */}
              {workspaceType === 'FAMILY' ? (
                <div className="space-y-2">
                  <span className="block text-xs font-semibold text-[#111317]">
                    {t.openFinance.visibilityLabel}
                  </span>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {(['PRIVATE', 'SHARED'] as const).map((vis) => {
                      const active = visibility === vis;
                      return (
                        <button
                          key={vis}
                          type="button"
                          onClick={() => setVisibility(vis)}
                          aria-pressed={active}
                          className={`rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                            active
                              ? 'border-[#FF5500] bg-[#FFF0E6]/60'
                              : 'border-[#E2E8F0] bg-white hover:bg-[#F9FAFC]'
                          }`}
                        >
                          <p
                            className={`text-xs font-semibold ${
                              active ? 'text-[#D9480F]' : 'text-[#111317]'
                            }`}
                          >
                            {t.enums.visibility[vis]}
                          </p>
                          <p className="mt-0.5 text-[11px] text-[#64748B]">
                            {vis === 'PRIVATE'
                              ? t.openFinance.visibilityPrivateHint
                              : t.openFinance.visibilitySharedHint}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {/* Footer */}
              <div className="flex items-center justify-end gap-2 border-t border-[#E2E8F0] pt-4">
                <button
                  type="button"
                  disabled={starting}
                  onClick={handleCloseSafe}
                  className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-semibold text-[#475569] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-50"
                >
                  {t.common.cancel}
                </button>
                <button
                  type="submit"
                  disabled={
                    starting ||
                    loadingCatalog ||
                    configuredProviders.length === 0 ||
                    !selectedInstitutionCode
                  }
                  className="inline-flex items-center gap-2 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {starting ? (
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  ) : null}
                  <span>
                    {starting
                      ? t.openFinance.startingConnectCta
                      : t.openFinance.startConnectCta}
                  </span>
                </button>
              </div>
            </form>
          ) : step === 2 && activeSession ? (
            <div className="space-y-5">
              {/* Connection context card */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-4">
                <div className="flex items-center gap-3">
                  <div
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border font-display text-xs font-bold ${getInstitutionBadgeClasses(activeSession.connection.institution_code)}`}
                  >
                    {getInstitutionMonogram(activeSession.connection.institution_code)}
                  </div>
                  <div>
                    <p className="text-sm font-semibold text-[#111317]">
                      {activeSession.connection.institution_name}
                    </p>
                    <p className="text-[11px] text-[#64748B]">
                      {t.openFinance.consentDaysOption(activeSession.consent_days)} ·{' '}
                      {t.enums.visibility[activeSession.connection.visibility]}
                    </p>
                  </div>
                </div>
                <Badge tone="orange">
                  {t.openFinance.providerLabel[activeSession.connection.provider]}
                </Badge>
              </div>

              <div className="space-y-2">
                <h3 className="font-display text-sm font-semibold text-[#111317]">
                  {isRenewal
                    ? t.openFinance.step2RenewHeading
                    : t.openFinance.step2Heading}
                </h3>
                <p className="text-xs leading-relaxed text-[#64748B]">
                  {isSandboxStep2
                    ? t.openFinance.step2SandboxDesc
                    : t.openFinance.step2LiveDesc}
                </p>
              </div>

              {isSandboxStep2 && activeSession.sandbox_item_id ? (
                <div className="rounded-2xl border border-[#FFD8BF] bg-[#FFF0E6]/50 p-5 text-center">
                  <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-2xl border border-[#FFD8BF] bg-white text-[#FF5500]">
                    <Sparkles className="h-5 w-5" />
                  </div>
                  <button
                    type="button"
                    disabled={completing}
                    onClick={() =>
                      void handleCompleteConnect(activeSession.sandbox_item_id!)
                    }
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#FF5500] px-5 py-2.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {completing ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ShieldCheck className="h-4 w-4" />
                    )}
                    <span>
                      {completing
                        ? t.openFinance.sandboxAuthorizingCta
                        : t.openFinance.sandboxOneClickCta}
                    </span>
                  </button>
                </div>
              ) : (
                <div className="space-y-4">
                  {widgetUrlSafe ? (
                    <a
                      href={activeSession.widget_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#FF5500] px-4 py-2.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00]"
                    >
                      <ExternalLink className="h-4 w-4" />
                      <span>{t.openFinance.openWidgetCta}</span>
                    </a>
                  ) : (
                    <div
                      role="alert"
                      className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#DC2626]"
                    >
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>{t.openFinance.unsafeWidgetUrlError}</span>
                    </div>
                  )}

                  <form
                    onSubmit={handleManualLiveSubmit}
                    className="space-y-3 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-4"
                  >
                    <div>
                      <label
                        htmlFor="open-finance-manual-item-id"
                        className="mb-1 block text-xs font-semibold text-[#111317]"
                      >
                        {t.openFinance.manualItemIdLabel}
                      </label>
                      <input
                        id="open-finance-manual-item-id"
                        type="text"
                        autoComplete="off"
                        spellCheck={false}
                        disabled={completing}
                        value={manualExternalItemId}
                        onChange={(e) => setManualExternalItemId(e.target.value)}
                        placeholder={t.openFinance.manualItemIdPlaceholder}
                        className="qg-input w-full rounded-xl px-3 py-2 text-xs"
                      />
                      <p className="mt-1 text-[11px] text-[#64748B]">
                        {t.openFinance.manualItemIdHint}
                      </p>
                    </div>
                    <button
                      type="submit"
                      disabled={completing || manualExternalItemId.trim().length === 0}
                      className="inline-flex items-center gap-2 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-4 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFE3D1] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {completing ? (
                        <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                      ) : null}
                      <span>
                        {completing
                          ? t.openFinance.completingConsentCta
                          : t.openFinance.completeLiveConsentCta}
                      </span>
                    </button>
                  </form>
                </div>
              )}

              {/* Footer */}
              <div className="flex items-center justify-between gap-2 border-t border-[#E2E8F0] pt-4">
                {!isRenewal ? (
                  <button
                    type="button"
                    disabled={completing}
                    onClick={() => {
                      setErrorMsg(null);
                      setStep(1);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[#E2E8F0] bg-white px-3.5 py-2 text-xs font-semibold text-[#475569] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-50"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    <span>{t.openFinance.backToInstitutionsCta}</span>
                  </button>
                ) : (
                  <span />
                )}
                <button
                  type="button"
                  disabled={completing}
                  onClick={handleCloseSafe}
                  className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-semibold text-[#475569] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-50"
                >
                  {t.common.cancel}
                </button>
              </div>
            </div>
          ) : step === 3 && activeSession && syncSummary ? (
            <div className="space-y-5">
              <div className="flex flex-col items-center rounded-2xl border border-[#FFD8BF] bg-[#FFF0E6]/50 px-5 py-6 text-center">
                <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-[#FFD8BF] bg-white text-[#D9480F]">
                  <CheckCircle2 className="h-6 w-6" />
                </div>
                <h3 className="font-display text-base font-bold text-[#111317]">
                  {isRenewal
                    ? t.openFinance.step3RenewSuccessTitle
                    : t.openFinance.step3SuccessTitle}
                </h3>
                <p className="mt-1 max-w-md text-xs text-[#64748B]">
                  {t.openFinance.step3SuccessSubtitle(
                    activeSession.connection.institution_name,
                  )}
                </p>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3 text-center">
                  <p className="font-num text-xl font-bold text-[#111317]">
                    {syncSummary.accounts_updated}
                  </p>
                  <p className="mt-0.5 text-[11px] text-[#64748B]">
                    {t.openFinance.summaryAccountsUpdated}
                  </p>
                </div>
                <div className="rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3 text-center">
                  <p className="font-num text-xl font-bold text-[#D9480F]">
                    {syncSummary.reserves_updated}
                  </p>
                  <p className="mt-0.5 text-[11px] text-[#64748B]">
                    {t.openFinance.summaryReservesUpdated}
                  </p>
                </div>
                <div className="rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3 text-center">
                  <p className="font-num text-xl font-bold text-[#111317]">
                    {syncSummary.transactions_ingested}
                  </p>
                  <p className="mt-0.5 text-[11px] text-[#64748B]">
                    {t.openFinance.summaryTransactionsIngested}
                  </p>
                </div>
                <div className="rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3 text-center">
                  <p className="font-num text-xl font-bold text-[#64748B]">
                    {syncSummary.transactions_deduplicated}
                  </p>
                  <p className="mt-0.5 text-[11px] text-[#64748B]">
                    {t.openFinance.summaryTransactionsDeduplicated}
                  </p>
                </div>
              </div>

              <div className="flex items-center justify-end border-t border-[#E2E8F0] pt-4">
                <button
                  type="button"
                  onClick={() => {
                    onConnected();
                    onClose();
                  }}
                  className="rounded-xl bg-[#FF5500] px-5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00]"
                >
                  {t.common.done}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
