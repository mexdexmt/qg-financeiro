import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  Download,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { api } from '../api/client';
import { useI18n } from '../i18n/I18nContext';
import { encodeQrMatrix, renderQrSvgPath } from '../lib/qr-svg';
import { OtpCodeInput } from './OtpCodeInput';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export type TotpModalMode = 'setup' | 'regenerate';

export interface TotpSetupModalProps {
  isOpen: boolean;
  mode: TotpModalMode;
  onClose: () => void;
  onCompleted: () => void | Promise<void>;
}

type SetupStep = 1 | 2 | 3;

export function TotpSetupModal({
  isOpen,
  mode,
  onClose,
  onCompleted,
}: TotpSetupModalProps) {
  const { t, formatApiError } = useI18n();
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const [step, setStep] = useState<SetupStep>(1);
  const [loadingInit, setLoadingInit] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [manualSecret, setManualSecret] = useState('');
  const [otpauthUrl, setOtpauthUrl] = useState('');
  const [issuer, setIssuer] = useState('QG Bank');
  const [otpCode, setOtpCode] = useState('');
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [copiedCodes, setCopiedCodes] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const purgeSensitiveState = useCallback(() => {
    setManualSecret('');
    setOtpauthUrl('');
    setOtpCode('');
    setBackupCodes([]);
    setCopiedSecret(false);
    setCopiedCodes(false);
    setErrorMsg(null);
  }, []);

  const loadInitialData = useCallback(async () => {
    setLoadingInit(true);
    setErrorMsg(null);
    try {
      if (mode === 'setup') {
        const res = await api.setupTotp();
        setManualSecret(res.manual_secret || res.secret);
        setOtpauthUrl(res.otpauth_url);
        setIssuer(res.issuer || 'QG Bank');
        setStep(1);
      } else {
        const res = await api.regenerateBackupCodes();
        setBackupCodes(res.backup_codes);
        setStep(3);
      }
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoadingInit(false);
    }
  }, [mode, formatApiError]);

  useEffect(() => {
    if (!isOpen) {
      purgeSensitiveState();
      setStep(1);
      setLoadingInit(false);
      setSubmitting(false);
      return undefined;
    }

    purgeSensitiveState();
    void loadInitialData();

    return () => {
      purgeSensitiveState();
    };
  }, [isOpen, purgeSensitiveState, loadInitialData]);

  const handleCloseSafe = useCallback(() => {
    if (submitting) {
      return;
    }
    const hadBackupCodes = backupCodes.length > 0;
    purgeSensitiveState();
    onClose();
    if (hadBackupCodes) {
      void onCompleted();
    }
  }, [submitting, backupCodes.length, purgeSensitiveState, onClose, onCompleted]);

  // Escape & keyboard focus trap
  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }

    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        handleCloseSafe();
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

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      previouslyFocused?.focus();
    };
  }, [isOpen, handleCloseSafe]);

  const qrSvg = useMemo(() => {
    if (!otpauthUrl) {
      return null;
    }
    try {
      const matrix = encodeQrMatrix(otpauthUrl);
      return renderQrSvgPath(matrix, 4);
    } catch {
      return null;
    }
  }, [otpauthUrl]);

  if (!isOpen) {
    return null;
  }

  const formattedManualSecret = manualSecret.replace(/(.{4})/g, '$1 ').trim();

  const handleCopySecret = async () => {
    if (!manualSecret) {
      return;
    }
    try {
      await navigator.clipboard.writeText(manualSecret);
      setCopiedSecret(true);
      window.setTimeout(() => setCopiedSecret(false), 2_000);
    } catch {
      // Clipboard may be restricted in non-HTTPS contexts
    }
  };

  const handleCopyAllBackupCodes = async () => {
    if (backupCodes.length === 0) {
      return;
    }
    const text = [
      t.iam.totpBackupFileHeader,
      t.iam.totpBackupFileWarning,
      '',
      ...backupCodes,
    ].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedCodes(true);
      window.setTimeout(() => setCopiedCodes(false), 2_200);
    } catch {
      // Ignore restricted clipboard
    }
  };

  const handleDownloadBackupCodes = () => {
    if (backupCodes.length === 0) {
      return;
    }
    const content = [
      t.iam.totpBackupFileHeader,
      t.iam.totpBackupFileWarning,
      '',
      ...backupCodes.map((code, idx) => `${String(idx + 1).padStart(2, '0')}. ${code}`),
      '',
    ].join('\n');

    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'qg-bank-backup-codes.txt';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const submitVerifyTotp = async (overrideCode?: string) => {
    if (submitting) {
      return;
    }
    const clean = (overrideCode ?? otpCode).replace(/\D/g, '');
    if (clean.length !== 6) {
      setErrorMsg(t.iam.mfaErrSixDigits);
      return;
    }

    setErrorMsg(null);
    setSubmitting(true);
    try {
      const res = await api.verifyTotpSetup({ code: clean });
      // Clear secret/URI immediately once activated
      setManualSecret('');
      setOtpauthUrl('');
      setOtpCode('');
      setBackupCodes(res.backup_codes);
      setStep(3);
    } catch (err) {
      setErrorMsg(formatApiError(err));
      setOtpCode('');
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitVerifyTotp();
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[#111317]/40 p-4 backdrop-blur-[2px]"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          handleCloseSafe();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="totp-setup-modal-title"
        className="qg-card-elevated qg-modal-enter flex max-h-[90vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-[#E2E8F0] bg-white"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#E2E8F0] px-6 py-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] text-[#FF5500]">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h2
                id="totp-setup-modal-title"
                className="font-display text-base font-semibold text-[#111317]"
              >
                {mode === 'setup' ? t.iam.totpModalTitle : t.iam.totpRegenerateTitle}
              </h2>
              <p className="mt-0.5 text-xs text-[#64748B]">
                {mode === 'setup' ? t.iam.totpModalSubtitle : t.iam.totpRegenerateSubtitle}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={submitting}
            onClick={handleCloseSafe}
            aria-label={t.common.closeModalAria}
            className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Stepper Bar (Setup mode) */}
        {mode === 'setup' ? (
          <div className="grid grid-cols-3 gap-1.5 border-b border-[#E2E8F0] bg-[#F9FAFC] px-6 py-2.5">
            {(
              [
                [1, t.iam.totpStep1Label],
                [2, t.iam.totpStep2Label],
                [3, t.iam.totpStep3Label],
              ] as const
            ).map(([stepNum, label]) => {
              const isActive = step === stepNum;
              const isDone = step > stepNum;
              return (
                <div
                  key={stepNum}
                  className={`rounded-lg px-2 py-1 text-center text-[11px] font-semibold transition-colors ${
                    isActive
                      ? 'border border-[#FFD8BF] bg-[#FFF0E6] text-[#D9480F]'
                      : isDone
                        ? 'bg-[#F1F5F9] text-[#111317]'
                        : 'text-[#94A3B8]'
                  }`}
                >
                  {label}
                </div>
              );
            })}
          </div>
        ) : null}

        {/* Content */}
        <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
          {errorMsg ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#DC2626]"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div className="flex-1">
                <span>{errorMsg}</span>
              </div>
              {loadingInit || (mode === 'setup' && !otpauthUrl) || (mode === 'regenerate' && backupCodes.length === 0) ? (
                <button
                  type="button"
                  onClick={() => void loadInitialData()}
                  className="shrink-0 rounded-lg border border-red-200 bg-white px-2 py-1 text-[11px] font-semibold text-[#DC2626] hover:bg-[#FEF2F2]"
                >
                  {t.common.retry}
                </button>
              ) : null}
            </div>
          ) : null}

          {loadingInit ? (
            <div className="flex flex-col items-center justify-center gap-2.5 py-10 text-xs text-[#64748B]">
              <RefreshCw className="h-5 w-5 animate-spin text-[#FF5500]" />
              <span>{t.iam.totpLoadingSetup}</span>
            </div>
          ) : step === 1 && mode === 'setup' && otpauthUrl ? (
            <div className="space-y-4">
              <p className="text-xs leading-relaxed text-[#64748B]">
                {t.iam.totpScanInstruction}
              </p>

              {/* High-contrast white QR Code card (immune to dark mode color inversion) */}
              {qrSvg ? (
                <div className="flex justify-center">
                  <div
                    className="inline-flex flex-col items-center rounded-2xl border border-[#E2E8F0] p-3 shadow-xs"
                    style={{ backgroundColor: '#FFFFFF' }}
                  >
                    <svg
                      role="img"
                      aria-label={t.iam.totpQrAlt}
                      viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
                      className="h-48 w-48"
                      shapeRendering="crispEdges"
                    >
                      <rect
                        width={qrSvg.viewBoxSize}
                        height={qrSvg.viewBoxSize}
                        fill="#FFFFFF"
                      />
                      <path d={qrSvg.pathData} fill="#111317" />
                    </svg>
                    <span
                      className="mt-1 text-[10px] font-semibold tracking-wide uppercase"
                      style={{ color: '#475569' }}
                    >
                      {t.iam.totpIssuerLabel} {issuer}
                    </span>
                  </div>
                </div>
              ) : null}

              {/* Manual Base32 Secret */}
              <div className="rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-[#64748B]">
                    {t.iam.totpManualKeyLabel}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopySecret()}
                    className="inline-flex items-center gap-1 rounded-lg border border-[#FFD8BF] bg-[#FFF0E6] px-2 py-1 text-[11px] font-semibold text-[#D9480F] transition-colors hover:bg-[#FFE3D1]"
                  >
                    {copiedSecret ? (
                      <>
                        <Check className="h-3 w-3" />
                        <span>{t.iam.totpCopiedCta}</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        <span>{t.iam.totpCopySecretCta}</span>
                      </>
                    )}
                  </button>
                </div>
                <p className="font-num select-all break-all text-xs font-semibold tracking-wider text-[#111317]">
                  {formattedManualSecret}
                </p>
              </div>

              <div className="flex items-center justify-end gap-2 border-t border-[#E2E8F0] pt-4">
                <button
                  type="button"
                  onClick={handleCloseSafe}
                  className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-semibold text-[#475569] hover:bg-[#F1F5F9]"
                >
                  {t.common.cancel}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setErrorMsg(null);
                    setStep(2);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00]"
                >
                  <span>{t.iam.totpContinueToVerifyCta}</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ) : step === 2 && mode === 'setup' ? (
            <form onSubmit={handleVerifyFormSubmit} className="space-y-4">
              <p className="text-xs leading-relaxed text-[#64748B]">
                {t.iam.totpEnterCodeInstruction}
              </p>

              <OtpCodeInput
                key="totp-setup-verify"
                value={otpCode}
                onChange={setOtpCode}
                onComplete={(full) => {
                  void submitVerifyTotp(full);
                }}
                disabled={submitting}
                autoFocus
                idPrefix="totp-setup-digit"
              />

              <div className="flex items-center justify-between gap-2 border-t border-[#E2E8F0] pt-4">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => {
                    setErrorMsg(null);
                    setOtpCode('');
                    setStep(1);
                  }}
                  className="inline-flex items-center gap-1 rounded-xl border border-[#E2E8F0] bg-white px-3.5 py-2 text-xs font-semibold text-[#475569] hover:bg-[#F1F5F9] disabled:opacity-50"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span>{t.iam.totpBackCta}</span>
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {submitting ? t.iam.totpActivatingCta : t.iam.totpActivateCta}
                </button>
              </div>
            </form>
          ) : step === 3 && backupCodes.length > 0 ? (
            <div className="space-y-4">
              {/* Clear One-Time Warning */}
              <div className="flex items-start gap-2.5 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-3.5 py-3 text-xs text-[#9A3412]">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#D9480F]" />
                <div>
                  <p className="font-semibold text-[#D9480F]">
                    {t.iam.totpBackupWarningTitle}
                  </p>
                  <p className="mt-0.5 leading-relaxed">{t.iam.totpBackupWarningBody}</p>
                </div>
              </div>

              {/* 8 Single-Use Backup Codes Grid */}
              <div className="grid grid-cols-2 gap-2">
                {backupCodes.map((code) => (
                  <div
                    key={code}
                    className="font-num select-all rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] px-3 py-2 text-center text-xs font-bold tracking-widest text-[#111317]"
                  >
                    {code}
                  </div>
                ))}
              </div>

              {/* Copy All + Download .txt */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => void handleCopyAllBackupCodes()}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-3 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFE3D1]"
                >
                  {copiedCodes ? (
                    <>
                      <Check className="h-3.5 w-3.5" />
                      <span>{t.iam.totpCopiedAllCodesCta}</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>{t.iam.totpCopyAllCodesCta}</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={handleDownloadBackupCodes}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#E2E8F0] bg-white px-3 py-2 text-xs font-semibold text-[#111317] transition-colors hover:bg-[#F1F5F9]"
                >
                  <Download className="h-3.5 w-3.5 text-[#FF5500]" />
                  <span>{t.iam.totpDownloadTxtCta}</span>
                </button>
              </div>

              <div className="flex justify-end border-t border-[#E2E8F0] pt-4">
                <button
                  type="button"
                  onClick={handleCloseSafe}
                  className="rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00]"
                >
                  {t.iam.totpDoneSavedCta}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
