import {
  AlertTriangle,
  Eye,
  EyeOff,
  Fingerprint,
  KeyRound,
  Lock,
  Mail,
  Send,
  ShieldAlert,
  Smartphone,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import { isStepUpResponse } from '../api/types';
import { useI18n } from '../i18n/I18nContext';
import {
  getPasskeyAssertion,
  isPasskeySupported,
  PasskeyBrowserError,
} from '../lib/webauthn-browser';
import { OtpCodeInput } from './OtpCodeInput';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

const EMAIL_RESEND_COOLDOWN_SECONDS = 60;

type StepUpMethod = 'password' | 'passkey' | 'totp' | 'email' | 'backup_code';

export interface StepUpModalProps {
  isOpen: boolean;
  onCancel: () => void;
  onVerified: (freshAccessToken: string) => void;
}

export function StepUpModal({ isOpen, onCancel, onVerified }: StepUpModalProps) {
  const { t, formatApiError } = useI18n();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);

  const [availableMethods, setAvailableMethods] = useState<StepUpMethod[]>(['password']);
  const [activeMethod, setActiveMethod] = useState<StepUpMethod>('password');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [otpCode, setOtpCode] = useState('');
  const [backupCode, setBackupCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [sendingEmail, setSendingEmail] = useState(false);
  const [emailSentMinutes, setEmailSentMinutes] = useState<number | null>(null);
  const [emailCooldown, setEmailCooldown] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const clearInputs = useCallback(() => {
    setPassword('');
    setShowPassword(false);
    setOtpCode('');
    setBackupCode('');
    setErrorMsg(null);
    setEmailSentMinutes(null);
    setEmailCooldown(0);
  }, []);

  // Load user's available step-up factors whenever the interceptor opens this modal
  useEffect(() => {
    if (!isOpen) {
      clearInputs();
      setSubmitting(false);
      setSendingEmail(false);
      return undefined;
    }

    let cancelled = false;
    clearInputs();

    async function loadFactors() {
      const [mfaRes, oauthRes] = await Promise.allSettled([
        api.getMfaStatus(),
        api.listOAuthIdentities(),
      ]);

      if (cancelled) {
        return;
      }

      const mfa = mfaRes.status === 'fulfilled' ? mfaRes.value : null;
      const oauth = oauthRes.status === 'fulfilled' ? oauthRes.value : null;

      const methods: StepUpMethod[] = [];
      const hasPasskey =
        isPasskeySupported() && ((mfa?.passkeys_count ?? oauth?.passkey_count ?? 0) > 0);
      if (hasPasskey) {
        methods.push('passkey');
      }
      if (mfa?.totp_enabled) {
        methods.push('totp');
      }
      if (oauth?.has_password !== false) {
        methods.push('password');
      }
      if (mfa?.email_enabled || mfa?.email_fallback_enabled || methods.length === 0) {
        methods.push('email');
      }
      if ((mfa?.backup_codes_remaining ?? 0) > 0) {
        methods.push('backup_code');
      }

      const resolvedMethods: StepUpMethod[] = methods.length > 0 ? methods : ['password'];
      setAvailableMethods(resolvedMethods);

      // Prefer Password or TOTP or Passkey seamlessly
      const preferred: StepUpMethod = resolvedMethods.includes('passkey')
        ? 'passkey'
        : resolvedMethods.includes('totp')
          ? 'totp'
          : resolvedMethods.includes('password')
            ? 'password'
            : resolvedMethods[0]!;
      setActiveMethod(preferred);

      if (preferred === 'password') {
        requestAnimationFrame(() => passwordInputRef.current?.focus());
      }
    }

    void loadFactors();
    return () => {
      cancelled = true;
    };
  }, [isOpen, clearInputs]);

  useEffect(() => {
    if (emailCooldown <= 0) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      setEmailCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [emailCooldown]);

  const handleCancelSafe = useCallback(() => {
    if (submitting) {
      return;
    }
    clearInputs();
    onCancel();
  }, [submitting, clearInputs, onCancel]);

  // Capture-phase Esc & focus trap so pressing Esc cancels ONLY StepUpModal (not underlying drawers/modals!)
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
        handleCancelSafe();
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
  }, [isOpen, handleCancelSafe]);

  if (!isOpen) {
    return null;
  }

  const translatePasskeyError = (err: unknown): string => {
    if (err instanceof PasskeyBrowserError) {
      if (err.code === 'CANCELLED') return t.iam.passkeyCancelled;
      if (err.code === 'NOT_SUPPORTED') return t.iam.passkeyNotSupported;
      if (err.code === 'INVALID_STATE') return t.iam.passkeyAlreadyRegistered;
      return t.iam.passkeyGenericFailed;
    }
    return formatApiError(err);
  };

  const handleSelectMethod = (method: StepUpMethod) => {
    if (submitting) {
      return;
    }
    setActiveMethod(method);
    setOtpCode('');
    setBackupCode('');
    setPassword('');
    setErrorMsg(null);
  };

  const handleSendEmailCode = async () => {
    if (sendingEmail || emailCooldown > 0) {
      return;
    }
    setErrorMsg(null);
    setSendingEmail(true);
    try {
      const res = await api.sendEmailMfaCode({ purpose: 'step_up' });
      const mins = Math.max(1, Math.round(res.expires_in / 60));
      setEmailSentMinutes(mins);
      setEmailCooldown(EMAIL_RESEND_COOLDOWN_SECONDS);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setSendingEmail(false);
    }
  };

  const handlePasskeyVerify = async () => {
    if (submitting) {
      return;
    }
    setErrorMsg(null);
    setSubmitting(true);
    try {
      const optsRes = await api.getPasskeyLoginOptions({ mode: 'step_up' });
      const assertion = await getPasskeyAssertion(optsRes.options);
      const verifyRes = await api.verifyPasskeyLogin({
        challenge_id: optsRes.challenge_id,
        mode: 'step_up',
        credential: assertion,
      });

      if (!isStepUpResponse(verifyRes)) {
        setErrorMsg(t.errors.unexpected);
        return;
      }

      clearInputs();
      onVerified(verifyRes.access_token);
    } catch (err) {
      setErrorMsg(translatePasskeyError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const submitFactor = async (overrideCode?: string) => {
    if (submitting) {
      return;
    }
    if (activeMethod === 'passkey') {
      await handlePasskeyVerify();
      return;
    }

    setErrorMsg(null);

    if (activeMethod === 'password') {
      if (!password) {
        setErrorMsg(t.iam.stepUpErrPasswordRequired);
        return;
      }
    } else if (activeMethod === 'backup_code') {
      if (backupCode.trim().length < 4) {
        setErrorMsg(t.iam.mfaErrBackupCodeRequired);
        return;
      }
    } else {
      const clean = (overrideCode ?? otpCode).replace(/\D/g, '');
      if (clean.length !== 6) {
        setErrorMsg(t.iam.mfaErrSixDigits);
        return;
      }
    }

    setSubmitting(true);
    try {
      const payload =
        activeMethod === 'password'
          ? ({ method: 'password', password } as const)
          : activeMethod === 'backup_code'
            ? ({ method: 'backup_code', code: backupCode.trim() } as const)
            : activeMethod === 'email'
              ? ({ method: 'email', code: (overrideCode ?? otpCode).replace(/\D/g, '') } as const)
              : ({ method: 'totp', code: (overrideCode ?? otpCode).replace(/\D/g, '') } as const);

      const res = await api.verifyStepUp(payload);
      clearInputs();
      onVerified(res.access_token);
    } catch (err) {
      setErrorMsg(formatApiError(err));
      if (activeMethod === 'totp' || activeMethod === 'email') {
        setOtpCode('');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitFactor();
  };

  const methodMeta: Record<StepUpMethod, { label: string; icon: typeof Lock }> = {
    passkey: { label: t.iam.methodPasskeyLabel, icon: Fingerprint },
    totp: { label: t.iam.methodTotpLabel, icon: Smartphone },
    password: { label: t.iam.methodPasswordLabel, icon: Lock },
    email: { label: t.iam.methodEmailLabel, icon: Mail },
    backup_code: { label: t.iam.methodBackupCodeLabel, icon: KeyRound },
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-[#111317]/45 p-4 backdrop-blur-[2px]"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          handleCancelSafe();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="step-up-modal-title"
        className="qg-card-elevated qg-modal-enter w-full max-w-md overflow-hidden rounded-2xl border border-[#E2E8F0] bg-white"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#E2E8F0] px-6 py-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] text-[#FF5500]">
              <ShieldAlert className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h2
                id="step-up-modal-title"
                className="font-display text-base font-semibold text-[#111317]"
              >
                {t.iam.stepUpTitle}
              </h2>
              <p className="mt-0.5 text-xs text-[#64748B]">{t.iam.stepUpSubtitle}</p>
            </div>
          </div>

          <button
            type="button"
            disabled={submitting}
            onClick={handleCancelSafe}
            aria-label={t.common.closeModalAria}
            className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="space-y-4 px-6 py-5">
          {/* Method Selector */}
          {availableMethods.length > 1 ? (
            <div
              role="tablist"
              aria-label={t.iam.stepUpTitle}
              className="flex flex-wrap gap-1.5 rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] p-1"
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
                    className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold whitespace-nowrap transition-all ${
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
                    <span>{label}</span>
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

          {activeMethod === 'passkey' ? (
            <div className="space-y-4">
              <div className="flex flex-col items-center rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] px-4 py-5 text-center">
                <div className="mb-2.5 flex h-12 w-12 items-center justify-center rounded-2xl border border-[#FFD8BF] bg-[#FFF0E6] text-[#FF5500]">
                  <Fingerprint className="h-6 w-6" />
                </div>
                <p className="text-xs leading-relaxed text-[#64748B]">
                  {t.iam.stepUpPasskeyPromptHint}
                </p>
              </div>

              <div className="flex items-center justify-end gap-2 border-t border-[#E2E8F0] pt-4">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={handleCancelSafe}
                  className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-semibold text-[#475569] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-50"
                >
                  {t.iam.stepUpCancelCta}
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handlePasskeyVerify()}
                  className="inline-flex items-center gap-2 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <Fingerprint className="h-3.5 w-3.5" />
                  <span>
                    {submitting ? t.iam.stepUpPasskeyBusyCta : t.iam.stepUpPasskeyCta}
                  </span>
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              {activeMethod === 'password' ? (
                <div>
                  <label
                    htmlFor="step-up-password-input"
                    className="mb-1.5 block text-xs font-medium text-[#475569]"
                  >
                    {t.iam.stepUpPasswordLabel}
                  </label>
                  <div className="relative">
                    <input
                      id="step-up-password-input"
                      ref={passwordInputRef}
                      type={showPassword ? 'text' : 'password'}
                      autoFocus
                      autoComplete="current-password"
                      required
                      disabled={submitting}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={t.iam.stepUpPasswordPlaceholder}
                      className="qg-input w-full rounded-xl py-2.5 pr-10 pl-3.5 text-sm"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={
                        showPassword ? t.auth.hidePasswordAria : t.auth.showPasswordAria
                      }
                      className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded-lg p-1 text-[#64748B] hover:text-[#111317]"
                    >
                      {showPassword ? (
                        <EyeOff className="h-4 w-4" />
                      ) : (
                        <Eye className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                </div>
              ) : activeMethod === 'totp' ? (
                <div className="space-y-3">
                  <p className="text-xs leading-relaxed text-[#64748B]">
                    {t.iam.mfaTotpHint}
                  </p>
                  <OtpCodeInput
                    key="step-up-totp"
                    value={otpCode}
                    onChange={setOtpCode}
                    onComplete={(full) => {
                      void submitFactor(full);
                    }}
                    disabled={submitting}
                    autoFocus
                    idPrefix="step-up-totp-digit"
                  />
                </div>
              ) : activeMethod === 'email' ? (
                <div className="space-y-3">
                  <p className="text-xs leading-relaxed text-[#64748B]">
                    {t.iam.mfaEmailHint}
                  </p>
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
                    key="step-up-email"
                    value={otpCode}
                    onChange={setOtpCode}
                    onComplete={(full) => {
                      void submitFactor(full);
                    }}
                    disabled={submitting}
                    autoFocus={emailSentMinutes !== null}
                    idPrefix="step-up-email-digit"
                  />
                </div>
              ) : (
                <div className="space-y-2.5">
                  <p className="text-xs leading-relaxed text-[#64748B]">
                    {t.iam.mfaBackupCodeHint}
                  </p>
                  <div>
                    <label
                      htmlFor="step-up-backup-input"
                      className="mb-1.5 block text-xs font-medium text-[#475569]"
                    >
                      {t.iam.mfaBackupCodeLabel}
                    </label>
                    <input
                      id="step-up-backup-input"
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
                  onClick={handleCancelSafe}
                  className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-semibold text-[#475569] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-50"
                >
                  {t.iam.stepUpCancelCta}
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {submitting ? t.iam.stepUpConfirmingCta : t.iam.stepUpConfirmCta}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
