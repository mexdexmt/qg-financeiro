import {
  AlertTriangle,
  KeyRound,
  Mail,
  Send,
  ShieldCheck,
  Smartphone,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import {
  isLoginSuccessResponse,
  type LoginSuccessResponse,
  type MfaChallengeMethod,
  type MfaRequiredResponse,
} from '../api/types';
import { useI18n } from '../i18n/I18nContext';
import { OtpCodeInput } from './OtpCodeInput';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

const EMAIL_RESEND_COOLDOWN_SECONDS = 60;

export interface MfaChallengeModalProps {
  challenge: MfaRequiredResponse | null;
  onClose: () => void;
  onVerified: (result: LoginSuccessResponse) => Promise<void> | void;
}

export function MfaChallengeModal({
  challenge,
  onClose,
  onVerified,
}: MfaChallengeModalProps) {
  const { t, formatApiError } = useI18n();
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const availableMethods: MfaChallengeMethod[] =
    challenge && challenge.available_methods.length > 0
      ? challenge.available_methods
      : ['totp', 'email', 'backup_code'];

  const [activeMethod, setActiveMethod] = useState<MfaChallengeMethod>('totp');
  const [otpCode, setOtpCode] = useState('');
  const [backupCode, setBackupCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [sendingEmail, setSendingEmail] = useState(false);
  const [emailSentMinutes, setEmailSentMinutes] = useState<number | null>(null);
  const [emailCooldown, setEmailCooldown] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isOpen = challenge !== null;

  // Reset & purge all sensitive input state on open/close
  useEffect(() => {
    if (!challenge) {
      setOtpCode('');
      setBackupCode('');
      setErrorMsg(null);
      setEmailSentMinutes(null);
      setEmailCooldown(0);
      setSubmitting(false);
      setSendingEmail(false);
      return;
    }

    const preferred: MfaChallengeMethod = challenge.available_methods.includes('totp')
      ? 'totp'
      : challenge.available_methods[0] ?? 'totp';
    setActiveMethod(preferred);
    setOtpCode('');
    setBackupCode('');
    setErrorMsg(null);
    setEmailSentMinutes(null);
    setEmailCooldown(0);
  }, [challenge]);

  // Resend cooldown countdown
  useEffect(() => {
    if (emailCooldown <= 0) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      setEmailCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [emailCooldown]);

  const handleCloseSafe = useCallback(() => {
    if (submitting) {
      return;
    }
    setOtpCode('');
    setBackupCode('');
    setErrorMsg(null);
    onClose();
  }, [submitting, onClose]);

  // Escape dismissal & keyboard focus trap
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

  if (!challenge) {
    return null;
  }

  const handleSelectMethod = (method: MfaChallengeMethod) => {
    if (submitting) {
      return;
    }
    setActiveMethod(method);
    setOtpCode('');
    setBackupCode('');
    setErrorMsg(null);
  };

  const handleSendEmailCode = async () => {
    if (sendingEmail || emailCooldown > 0) {
      return;
    }
    setErrorMsg(null);
    setSendingEmail(true);
    try {
      const res = await api.sendEmailMfaCode({
        mfa_challenge_token: challenge.mfa_challenge_token,
        purpose: 'login_mfa',
      });
      const mins = Math.max(1, Math.round(res.expires_in / 60));
      setEmailSentMinutes(mins);
      setEmailCooldown(EMAIL_RESEND_COOLDOWN_SECONDS);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setSendingEmail(false);
    }
  };

  const submitCode = async (overrideCode?: string) => {
    if (submitting) {
      return;
    }
    setErrorMsg(null);

    const codeToVerify =
      activeMethod === 'backup_code'
        ? backupCode.trim()
        : (overrideCode ?? otpCode).replace(/\D/g, '');

    if (activeMethod === 'backup_code') {
      if (codeToVerify.length < 4) {
        setErrorMsg(t.iam.mfaErrBackupCodeRequired);
        return;
      }
    } else if (codeToVerify.length !== 6) {
      setErrorMsg(t.iam.mfaErrSixDigits);
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.verifyMfaChallenge({
        mfa_challenge_token: challenge.mfa_challenge_token,
        method: activeMethod,
        code: codeToVerify,
      });

      if (!isLoginSuccessResponse(res)) {
        setErrorMsg(t.errors.unexpected);
        return;
      }

      setOtpCode('');
      setBackupCode('');
      await onVerified(res);
    } catch (err) {
      setErrorMsg(formatApiError(err));
      if (activeMethod !== 'backup_code') {
        setOtpCode('');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitCode();
  };

  const methodMeta: Record<
    MfaChallengeMethod,
    { label: string; icon: typeof Smartphone }
  > = {
    totp: { label: t.iam.methodTotpLabel, icon: Smartphone },
    email: { label: t.iam.methodEmailLabel, icon: Mail },
    backup_code: { label: t.iam.methodBackupCodeLabel, icon: KeyRound },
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
        aria-labelledby="mfa-challenge-modal-title"
        className="qg-card-elevated qg-modal-enter w-full max-w-md overflow-hidden rounded-2xl border border-[#E2E8F0] bg-white"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#E2E8F0] px-6 py-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] text-[#FF5500]">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h2
                id="mfa-challenge-modal-title"
                className="font-display text-base font-semibold text-[#111317]"
              >
                {t.iam.mfaChallengeTitle}
              </h2>
              <p className="mt-0.5 text-xs text-[#64748B]">{t.iam.mfaChallengeSubtitle}</p>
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

        {/* Body */}
        <div className="space-y-4 px-6 py-5">
          {/* Method Switcher */}
          {availableMethods.length > 1 ? (
            <div
              role="tablist"
              aria-label={t.iam.mfaChallengeTitle}
              className="grid gap-1 rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] p-1"
              style={{
                gridTemplateColumns: `repeat(${availableMethods.length}, minmax(0, 1fr))`,
              }}
            >
              {availableMethods.map((method) => {
                const { label, icon: Icon } = methodMeta[method];
                const selected = activeMethod === method;
                return (
                  <button
                    key={method}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    disabled={submitting}
                    onClick={() => handleSelectMethod(method)}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-[11px] font-semibold transition-all ${
                      selected
                        ? 'bg-white text-[#111317] shadow-xs'
                        : 'text-[#64748B] hover:text-[#111317]'
                    }`}
                  >
                    <Icon
                      className={`h-3.5 w-3.5 shrink-0 ${
                        selected ? 'text-[#FF5500]' : 'text-[#94A3B8]'
                      }`}
                    />
                    <span className="truncate">{label}</span>
                  </button>
                );
              })}
            </div>
          ) : null}

          {errorMsg ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#DC2626]"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          ) : null}

          <form onSubmit={handleSubmit} className="space-y-4">
            {activeMethod === 'totp' ? (
              <div className="space-y-3">
                <p className="text-xs leading-relaxed text-[#64748B]">{t.iam.mfaTotpHint}</p>
                <OtpCodeInput
                  key="mfa-totp-input"
                  value={otpCode}
                  onChange={setOtpCode}
                  onComplete={(full) => {
                    void submitCode(full);
                  }}
                  disabled={submitting}
                  autoFocus
                  idPrefix="mfa-totp-digit"
                />
              </div>
            ) : activeMethod === 'email' ? (
              <div className="space-y-3">
                <p className="text-xs leading-relaxed text-[#64748B]">{t.iam.mfaEmailHint}</p>

                {emailSentMinutes !== null ? (
                  <div
                    role="status"
                    className="rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-3 py-2 text-xs font-medium text-[#9A3412]"
                  >
                    {t.iam.mfaEmailSentBanner(emailSentMinutes)}
                  </div>
                ) : null}

                <button
                  type="button"
                  disabled={sendingEmail || emailCooldown > 0 || submitting}
                  onClick={() => void handleSendEmailCode()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-3.5 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFE3D1] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <Send className="h-3.5 w-3.5" />
                  <span>
                    {sendingEmail
                      ? t.iam.mfaSendingEmailCta
                      : emailCooldown > 0
                        ? t.iam.mfaResendEmailCooldown(emailCooldown)
                        : t.iam.mfaSendEmailCta}
                  </span>
                </button>

                <OtpCodeInput
                  key="mfa-email-input"
                  value={otpCode}
                  onChange={setOtpCode}
                  onComplete={(full) => {
                    void submitCode(full);
                  }}
                  disabled={submitting}
                  autoFocus={emailSentMinutes !== null}
                  idPrefix="mfa-email-digit"
                />
              </div>
            ) : (
              <div className="space-y-2.5">
                <p className="text-xs leading-relaxed text-[#64748B]">
                  {t.iam.mfaBackupCodeHint}
                </p>
                <div>
                  <label
                    htmlFor="mfa-backup-code-input"
                    className="mb-1.5 block text-xs font-medium text-[#475569]"
                  >
                    {t.iam.mfaBackupCodeLabel}
                  </label>
                  <input
                    id="mfa-backup-code-input"
                    type="text"
                    autoFocus
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={32}
                    disabled={submitting}
                    value={backupCode}
                    onChange={(e) => setBackupCode(e.target.value.toUpperCase())}
                    placeholder={t.iam.mfaBackupCodePlaceholder}
                    className="qg-input font-num w-full rounded-xl px-3.5 py-2.5 text-center text-sm font-semibold tracking-widest uppercase"
                  />
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 border-t border-[#E2E8F0] pt-4">
              <button
                type="button"
                disabled={submitting}
                onClick={handleCloseSafe}
                className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-semibold text-[#475569] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-50"
              >
                {t.common.cancel}
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {submitting ? t.iam.mfaVerifyingCta : t.iam.mfaVerifyCta}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
