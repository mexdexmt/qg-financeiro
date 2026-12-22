import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Lock,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { formatApiError } from '../lib/errors';

type AuthMode = 'login' | 'register';
type ApiHealthState = 'checking' | 'connected' | 'offline';

const IS_DEV = import.meta.env.DEV;
const LOCAL_DEMO_CREDENTIALS = IS_DEV
  ? {
      email: 'demo@qgfinanceiro.local',
      password: 'DemoBanking!2026',
    }
  : null;

export function AuthView() {
  const { login, register, sessionNotice, clearSessionNotice } = useAuth();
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
    if (!LOCAL_DEMO_CREDENTIALS) {
      return;
    }
    setMode('login');
    setEmail(LOCAL_DEMO_CREDENTIALS.email);
    setPassword(LOCAL_DEMO_CREDENTIALS.password);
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
      setErrorMsg('Please enter your email address.');
      return;
    }

    if (mode === 'register') {
      if (displayName.trim().length === 0) {
        setErrorMsg('Please enter a display name for your workspace profile.');
        return;
      }
      if (password.length < 12 || password.length > 128) {
        setErrorMsg('Password must be between 12 and 128 characters.');
        return;
      }
    } else if (password.length === 0) {
      setErrorMsg('Please enter your password.');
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
    <div className="flex min-h-screen flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-md space-y-5">
        {/* Brand Header */}
        <div className="flex flex-col items-center text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-emerald-500/35 bg-emerald-500/10 text-emerald-400 shadow-lg shadow-emerald-950/40">
            <ShieldCheck className="h-6 w-6" />
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-100">
            QG Financeiro
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Personal &amp; Family Double-Entry Financial Headquarters
          </p>
        </div>

        {/* API Connectivity Banner */}
        {apiHealth === 'connected' ? (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-200">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
              <span>Connected to local QG Financeiro API</span>
            </div>
            <span className="font-num text-[11px] text-emerald-300/80">/health OK</span>
          </div>
        ) : apiHealth === 'offline' ? (
          <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-3 text-xs text-amber-200">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                <div>
                  <p className="font-semibold text-amber-100">
                    {IS_DEV ? 'Local API is not reachable' : 'API service is not reachable'}
                  </p>
                  <p className="mt-0.5 text-amber-200/85">
                    {IS_DEV ? (
                      <>
                        Start the backend server with{' '}
                        <code className="font-num rounded bg-amber-950/60 px-1 py-0.5 text-[11px]">
                          npm run dev
                        </code>{' '}
                        or{' '}
                        <code className="font-num rounded bg-amber-950/60 px-1 py-0.5 text-[11px]">
                          npm run dev:demo
                        </code>{' '}
                        on port 3000.
                      </>
                    ) : (
                      'Unable to reach the QG Financeiro API endpoint. Verify that the backend service is running and try again.'
                    )}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void checkHealth()}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-400/30 bg-amber-500/15 px-2 py-1 text-[11px] font-medium text-amber-100 hover:bg-amber-500/25"
              >
                <RefreshCw className="h-3 w-3" />
                Retry
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2 rounded-xl border border-slate-800 bg-[#111827] px-3.5 py-2.5 text-xs text-slate-400">
            <RefreshCw className="h-3.5 w-3.5 animate-spin text-slate-400" />
            <span>Checking local API connectivity...</span>
          </div>
        )}

        {/* Main Card */}
        <div className="bank-surface rounded-2xl p-6 shadow-2xl shadow-black/50">
          {/* Mode Tabs */}
          <div className="mb-5 grid grid-cols-2 rounded-xl border border-slate-800 bg-[#0b1120] p-1">
            <button
              type="button"
              onClick={() => handleModeSwitch('login')}
              className={`rounded-lg py-2 text-xs font-semibold transition-all ${
                mode === 'login'
                  ? 'bg-slate-800 text-slate-100 shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => handleModeSwitch('register')}
              className={`rounded-lg py-2 text-xs font-semibold transition-all ${
                mode === 'register'
                  ? 'bg-slate-800 text-slate-100 shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Register
            </button>
          </div>

          {sessionNotice ? (
            <div className="mb-4 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200">
              {sessionNotice}
            </div>
          ) : null}

          {errorMsg ? (
            <div
              role="alert"
              className="mb-4 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200"
            >
              {errorMsg}
            </div>
          ) : null}

          {IS_DEV && demoFilledNotice && mode === 'login' ? (
            <div className="mb-4 rounded-lg border border-teal-500/30 bg-teal-500/10 px-3 py-2 text-xs text-teal-200">
              Demo credentials pre-filled. Review and click <strong>Sign In</strong> to authenticate.
            </div>
          ) : null}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            {mode === 'register' ? (
              <div>
                <label
                  htmlFor="auth-display-name"
                  className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
                >
                  Display Name
                </label>
                <input
                  id="auth-display-name"
                  type="text"
                  autoComplete="name"
                  required
                  maxLength={100}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Primary Account Holder"
                  className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none transition-colors placeholder:text-slate-500 focus:border-emerald-500/70 focus:ring-2 focus:ring-emerald-500/20"
                />
              </div>
            ) : null}

            <div>
              <label
                htmlFor="auth-email"
                className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
              >
                Email Address
              </label>
              <input
                id="auth-email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@domain.example"
                className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none transition-colors placeholder:text-slate-500 focus:border-emerald-500/70 focus:ring-2 focus:ring-emerald-500/20"
              />
            </div>

            <div>
              <label
                htmlFor="auth-password"
                className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
              >
                Password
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
                  placeholder={mode === 'register' ? 'Minimum 12 characters' : 'Enter password'}
                  className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] py-2.5 pr-10 pl-3 text-sm text-slate-100 outline-none transition-colors placeholder:text-slate-500 focus:border-emerald-500/70 focus:ring-2 focus:ring-emerald-500/20"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-slate-400 hover:text-slate-200"
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
              {mode === 'register' ? (
                <p className="mt-1 text-[11px] text-slate-400">
                  12–128 characters. Automatically creates your default PERSONAL workspace (BRL).
                </p>
              ) : null}
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white shadow-lg shadow-emerald-950/40 transition-all hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span>
                {submitting
                  ? mode === 'login'
                    ? 'Authenticating...'
                    : 'Creating Workspace...'
                  : mode === 'login'
                    ? 'Sign In'
                    : 'Create Account & Workspace'}
              </span>
              <ArrowRight className="h-4 w-4" />
            </button>
          </form>

          {IS_DEV && LOCAL_DEMO_CREDENTIALS && mode === 'login' ? (
            <div className="mt-4 border-t border-slate-800/80 pt-4">
              <button
                type="button"
                onClick={handleFillDemoCredentials}
                className="flex w-full items-center justify-center gap-2 rounded-xl border border-slate-700/80 bg-[#0d1424] px-3 py-2 text-xs font-medium text-slate-300 transition-colors hover:border-teal-500/40 hover:bg-teal-500/10 hover:text-teal-200"
              >
                <Sparkles className="h-3.5 w-3.5 text-teal-400" />
                <span>Use Local Demo Credentials</span>
              </button>
            </div>
          ) : null}
        </div>

        {/* Security Footnote */}
        <div className="flex items-center justify-center gap-1.5 text-[11px] text-slate-500">
          <Lock className="h-3 w-3" />
          <span>Short-lived session token kept in tab sessionStorage · Integer-cent ledger</span>
        </div>
      </div>
    </div>
  );
}
