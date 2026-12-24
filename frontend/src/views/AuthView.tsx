import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Lock,
  Moon,
  RefreshCw,
  Sparkles,
  Sun,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';
import { useI18n } from '../i18n/I18nContext';

type AuthMode = 'login' | 'register';
type ApiHealthState = 'checking' | 'connected' | 'offline';

const IS_DEV = import.meta.env.DEV;
const LOCAL_DEMO_CONFIG = IS_DEV
  ? {
      email: 'demo@qgfinanceiro.local',
      password: 'DemoBanking!2026',
      copy: {
        'pt-BR': {
          offlineTitle: 'Servidor local indisponível',
          offlinePrefix: 'Inicie o backend com',
          offlineOr: 'ou',
          offlineSuffix: 'na porta 3000.',
          demoButton: 'Usar credenciais locais de demonstração',
          demoFilledNotice:
            'Credenciais de demonstração preenchidas. Revise e clique em "Entrar" para acessar.',
        },
        'en-US': {
          offlineTitle: 'Local server is not reachable',
          offlinePrefix: 'Start the backend with',
          offlineOr: 'or',
          offlineSuffix: 'on port 3000.',
          demoButton: 'Use Local Demo Credentials',
          demoFilledNotice:
            'Demo credentials filled in. Review and click "Sign In" to continue.',
        },
      },
    }
  : null;

export function AuthView() {
  const { login, register, sessionExpired, clearSessionNotice } = useAuth();
  const { isDark, toggleThemeLocal } = useTheme();
  const { locale, setLocale, t, formatApiError } = useI18n();

  const [mode, setMode] = useState<AuthMode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [demoFilledNotice, setDemoFilledNotice] = useState(false);
  const [apiHealth, setApiHealth] = useState<ApiHealthState>('checking');

  const checkHealth = useCallback(async () => {
    setApiHealth('checking');
    try {
      const res = await api.getHealth();
      setApiHealth(res.status === 'ok' ? 'connected' : 'offline');
    } catch {
      setApiHealth('offline');
    }
  }, []);

  useEffect(() => {
    void checkHealth();
  }, [checkHealth]);

  const handleModeSwitch = (nextMode: AuthMode) => {
    setMode(nextMode);
    setErrorMsg(null);
    setDemoFilledNotice(false);
    clearSessionNotice();
  };

  const handleFillDemoCredentials = () => {
    if (!LOCAL_DEMO_CONFIG) {
      return;
    }
    setMode('login');
    setEmail(LOCAL_DEMO_CONFIG.email);
    setPassword(LOCAL_DEMO_CONFIG.password);
    setErrorMsg(null);
    clearSessionNotice();
    setDemoFilledNotice(true);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    clearSessionNotice();

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setErrorMsg(t.auth.validationEmailRequired);
      return;
    }

    if (mode === 'register') {
      if (displayName.trim().length === 0) {
        setErrorMsg(t.auth.validationNameRequired);
        return;
      }
      if (password.length < 12 || password.length > 128) {
        setErrorMsg(t.auth.validationPasswordLength);
        return;
      }
    } else if (password.length === 0) {
      setErrorMsg(t.auth.validationPasswordRequired);
      return;
    }

    setSubmitting(true);
    try {
      if (mode === 'login') {
        await login({ email: trimmedEmail, password });
      } else {
        await register({
          email: trimmedEmail,
          password,
          display_name: displayName.trim(),
        });
      }
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="relative z-10 flex min-h-screen flex-col items-center justify-center px-4 py-12">
      {/* Top-right PT | EN Language Switcher & Light/Dark Toggle */}
      <div className="absolute top-5 right-5 flex items-center gap-2">
        <div
          role="group"
          aria-label={t.common.switchLanguageAria}
          className="inline-flex items-center rounded-lg border border-[#E2E8F0] bg-[#F1F5F9] p-0.5 text-xs font-semibold"
        >
          <button
            type="button"
            onClick={() => setLocale('pt-BR')}
            aria-pressed={locale === 'pt-BR'}
            className={`rounded-md px-2.5 py-1 transition-all ${
              locale === 'pt-BR'
                ? 'bg-white text-[#FF5500] shadow-xs'
                : 'text-[#64748B] hover:text-[#111317]'
            }`}
          >
            PT
          </button>
          <button
            type="button"
            onClick={() => setLocale('en-US')}
            aria-pressed={locale === 'en-US'}
            className={`rounded-md px-2.5 py-1 transition-all ${
              locale === 'en-US'
                ? 'bg-white text-[#FF5500] shadow-xs'
                : 'text-[#64748B] hover:text-[#111317]'
            }`}
          >
            EN
          </button>
        </div>

        <button
          type="button"
          onClick={() => toggleThemeLocal()}
          aria-pressed={isDark}
          aria-label={isDark ? t.theme.switchToLightAria : t.theme.switchToDarkAria}
          title={isDark ? t.theme.switchToLightTitle : t.theme.switchToDarkTitle}
          className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]"
        >
          {isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </button>
      </div>

      <div className="w-full max-w-md space-y-5">
        {/* Brand Header */}
        <div className="flex flex-col items-center text-center">
          <img
            src={isDark ? '/qg-logo-dark.png' : '/qg-logo.png'}
            alt={t.brand.name}
            className="mb-3 h-14 w-auto select-none object-contain"
          />
          <h1 className="font-display text-2xl font-bold tracking-tight text-[#111317]">
            {t.brand.name}
          </h1>
          <p className="mt-1 text-sm text-[#64748B]">{t.auth.subtitle}</p>
        </div>

        {/* API Connectivity Banner (Zero Green!) */}
        {apiHealth === 'connected' ? (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6]/75 px-3.5 py-2.5 text-xs text-[#9A3412]">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-[#D9480F]" />
              <span className="font-medium">{t.auth.apiConnected}</span>
            </div>
            <span className="font-num rounded-full bg-white px-2 py-0.5 text-[11px] font-semibold text-[#D9480F]">
              {t.auth.apiStatusOk}
            </span>
          </div>
        ) : apiHealth === 'offline' ? (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-3 text-xs text-amber-900">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                <div>
                  <p className="font-semibold">
                    {IS_DEV && LOCAL_DEMO_CONFIG
                      ? LOCAL_DEMO_CONFIG.copy[locale].offlineTitle
                      : t.auth.apiOfflineProdTitle}
                  </p>
                  <p className="mt-0.5 text-amber-800">
                    {IS_DEV && LOCAL_DEMO_CONFIG ? (
                      <>
                        {LOCAL_DEMO_CONFIG.copy[locale].offlinePrefix}{' '}
                        <code className="font-num rounded bg-amber-100 px-1 py-0.5 text-[11px] font-semibold">
                          npm run dev
                        </code>{' '}
                        {LOCAL_DEMO_CONFIG.copy[locale].offlineOr}{' '}
                        <code className="font-num rounded bg-amber-100 px-1 py-0.5 text-[11px] font-semibold">
                          npm run dev:demo
                        </code>{' '}
                        {LOCAL_DEMO_CONFIG.copy[locale].offlineSuffix}
                      </>
                    ) : (
                      t.auth.apiOfflineProdBody
                    )}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void checkHealth()}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
              >
                <RefreshCw className="h-3 w-3" />
                {t.common.retry}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2 rounded-xl border border-[#E2E8F0] bg-white px-3.5 py-2.5 text-xs text-[#64748B]">
            <RefreshCw className="h-3.5 w-3.5 animate-spin text-[#FF5500]" />
            <span>{t.auth.apiChecking}</span>
          </div>
        )}

        {/* Main Card */}
        <div className="qg-card-elevated rounded-2xl p-6">
          {/* Mode Tabs */}
          <div className="mb-5 grid grid-cols-2 rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] p-1">
            <button
              type="button"
              onClick={() => handleModeSwitch('login')}
              className={`rounded-lg py-2 text-xs font-semibold transition-all ${
                mode === 'login'
                  ? 'bg-white text-[#111317] shadow-xs'
                  : 'text-[#64748B] hover:text-[#111317]'
              }`}
            >
              {t.auth.signInTab}
            </button>
            <button
              type="button"
              onClick={() => handleModeSwitch('register')}
              className={`rounded-lg py-2 text-xs font-semibold transition-all ${
                mode === 'register'
                  ? 'bg-white text-[#111317] shadow-xs'
                  : 'text-[#64748B] hover:text-[#111317]'
              }`}
            >
              {t.auth.registerTab}
            </button>
          </div>

          {sessionExpired ? (
            <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900">
              {t.auth.sessionExpired}
            </div>
          ) : null}

          {errorMsg ? (
            <div
              role="alert"
              className="mb-4 rounded-xl border border-red-200 bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#DC2626]"
            >
              {errorMsg}
            </div>
          ) : null}

          {IS_DEV && LOCAL_DEMO_CONFIG && demoFilledNotice && mode === 'login' ? (
            <div className="mb-4 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-3 py-2 text-xs text-[#9A3412]">
              {LOCAL_DEMO_CONFIG.copy[locale].demoFilledNotice}
            </div>
          ) : null}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            {mode === 'register' ? (
              <div>
                <label
                  htmlFor="auth-display-name"
                  className="mb-1.5 block text-xs font-medium text-[#475569]"
                >
                  {t.auth.displayNameLabel}
                </label>
                <input
                  id="auth-display-name"
                  type="text"
                  autoComplete="name"
                  required
                  maxLength={100}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder={t.auth.displayNamePlaceholder}
                  className="qg-input w-full rounded-xl px-3.5 py-2.5 text-sm placeholder:text-[#94A3B8]"
                />
              </div>
            ) : null}

            <div>
              <label
                htmlFor="auth-email"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.auth.emailLabel}
              </label>
              <input
                id="auth-email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder={t.auth.emailPlaceholder}
                className="qg-input w-full rounded-xl px-3.5 py-2.5 text-sm placeholder:text-[#94A3B8]"
              />
            </div>

            <div>
              <label
                htmlFor="auth-password"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.auth.passwordLabel}
              </label>
              <div className="relative">
                <input
                  id="auth-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                  required
                  minLength={mode === 'register' ? 12 : 1}
                  maxLength={128}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={
                    mode === 'register'
                      ? t.auth.passwordPlaceholderRegister
                      : t.auth.passwordPlaceholderLogin
                  }
                  className="qg-input w-full rounded-xl py-2.5 pr-10 pl-3.5 text-sm placeholder:text-[#94A3B8]"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={
                    showPassword ? t.auth.hidePasswordAria : t.auth.showPasswordAria
                  }
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded-lg p-1 text-[#64748B] hover:text-[#111317]"
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
              {mode === 'register' ? (
                <p className="mt-1.5 text-[11px] text-[#64748B]">{t.auth.passwordHintRegister}</p>
              ) : null}
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#FF5500] px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span>
                {submitting
                  ? mode === 'login'
                    ? t.auth.submitLoginBusy
                    : t.auth.submitRegisterBusy
                  : mode === 'login'
                    ? t.auth.submitLogin
                    : t.auth.submitRegister}
              </span>
              <ArrowRight className="h-4 w-4" />
            </button>
          </form>

          {IS_DEV && LOCAL_DEMO_CONFIG && mode === 'login' ? (
            <div className="mt-4 border-t border-[#E2E8F0] pt-4">
              <button
                type="button"
                onClick={handleFillDemoCredentials}
                className="flex w-full items-center justify-center gap-2 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-3 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFE3D1]"
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>{LOCAL_DEMO_CONFIG.copy[locale].demoButton}</span>
              </button>
            </div>
          ) : null}
        </div>

        {/* Security Footnote */}
        <div className="flex items-center justify-center gap-1.5 text-[11px] text-[#64748B]">
          <Lock className="h-3 w-3" />
          <span>{t.auth.securityFootnote}</span>
        </div>
      </div>
    </div>
  );
}
