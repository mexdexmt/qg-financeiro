import { AlertTriangle, CheckCircle2, RefreshCw, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from './api/client';
import { InteractiveBackground } from './components/InteractiveBackground';
import { TabNav, type AppTab } from './components/TabNav';
import { TopBar } from './components/TopBar';
import { AuthProvider, useAuth } from './context/AuthContext';
import { PrivacyProvider } from './context/PrivacyContext';
import { ThemeProvider, useTheme } from './context/ThemeContext';
import { I18nProvider, useI18n } from './i18n/I18nContext';
import { consumeOAuthCallbackFromUrl } from './lib/oauth-flow';
import { AccountsLedgerView } from './views/AccountsLedgerView';
import { AuthView } from './views/AuthView';
import { BucketsGoalsView } from './views/BucketsGoalsView';
import { CardsView } from './views/CardsView';
import { ForecastView } from './views/ForecastView';
import { NotesPlansView } from './views/NotesPlansView';
import { OpenFinanceView } from './views/OpenFinanceView';
import { OverviewView } from './views/OverviewView';
import { ReconciliationView } from './views/ReconciliationView';

interface OAuthLinkBanner {
  status: 'linking' | 'ok' | 'err';
  text: string;
}

function AppShell() {
  const { isAuthenticated, isRestoring, activeWorkspace } = useAuth();
  const { isDark } = useTheme();
  const { t, formatApiError } = useI18n();
  const [activeTab, setActiveTab] = useState<AppTab>('overview');
  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const [oauthLinkBanner, setOauthLinkBanner] = useState<OAuthLinkBanner | null>(null);
  const oauthLinkProcessedRef = useRef(false);

  // Reset OAuth link callback state on logout
  useEffect(() => {
    if (!isAuthenticated) {
      oauthLinkProcessedRef.current = false;
      setOauthLinkBanner(null);
    }
  }, [isAuthenticated]);

  // Complete authenticated OAuth account linking (?code=...&state=...) when returning from Google/Apple
  useEffect(() => {
    if (isRestoring || !isAuthenticated || oauthLinkProcessedRef.current) {
      return undefined;
    }

    const callbackParams = consumeOAuthCallbackFromUrl('link');
    if (!callbackParams) {
      return undefined;
    }
    oauthLinkProcessedRef.current = true;

    if (callbackParams.providerError || !callbackParams.code || !callbackParams.state) {
      setOauthLinkBanner({
        status: 'err',
        text: t.iam.oauthCancelledError,
      });
      return undefined;
    }

    const { provider, code, state } = callbackParams;
    const providerLabel =
      provider === 'google' ? t.iam.providerGoogle : t.iam.providerApple;
    let cancelled = false;

    async function completeOAuthLink() {
      setOauthLinkBanner({
        status: 'linking',
        text: t.iam.oauthLinkProcessing,
      });
      try {
        await api.linkOAuthProvider(provider, { code, state });
        if (cancelled) {
          return;
        }
        setOauthLinkBanner({
          status: 'ok',
          text: t.iam.oauthLinkSuccessToast(providerLabel),
        });
        setIsProfileOpen(true);
      } catch (err) {
        if (!cancelled) {
          setOauthLinkBanner({
            status: 'err',
            text: formatApiError(err),
          });
        }
      }
    }

    void completeOAuthLink();
    return () => {
      cancelled = true;
    };
  }, [
    isRestoring,
    isAuthenticated,
    formatApiError,
    t.iam.oauthCancelledError,
    t.iam.oauthLinkProcessing,
    t.iam.oauthLinkSuccessToast,
    t.iam.providerGoogle,
    t.iam.providerApple,
  ]);

  // Auto-dismiss success banner after 8s
  useEffect(() => {
    if (oauthLinkBanner?.status !== 'ok') {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setOauthLinkBanner(null);
    }, 8_000);
    return () => window.clearTimeout(timer);
  }, [oauthLinkBanner]);

  if (isRestoring) {
    return (
      <>
        <InteractiveBackground />
        <div className="relative z-10 flex min-h-screen flex-col items-center justify-center gap-3 px-4 text-[#475569]">
          <img
            src={isDark ? '/qg-logo-dark.png' : '/qg-logo.png'}
            alt={t.brand.name}
            className="h-12 w-auto animate-pulse select-none object-contain"
          />
          <p className="text-xs font-medium tracking-wide text-[#64748B]">
            {t.common.verifyingSession}
          </p>
        </div>
      </>
    );
  }

  if (!isAuthenticated) {
    return (
      <>
        <InteractiveBackground />
        <AuthView />
      </>
    );
  }

  const workspaceKey = activeWorkspace?.id ?? 'none';

  return (
    <>
      <InteractiveBackground />
      <div className="relative z-10 flex min-h-screen flex-col text-[var(--text-primary)]">
        <TopBar
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          isProfileOpen={isProfileOpen}
          onOpenProfile={() => setIsProfileOpen(true)}
          onCloseProfile={() => setIsProfileOpen(false)}
        />
        <TabNav activeTab={activeTab} onSelectTab={setActiveTab} />

        <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-7 sm:px-6">
          {oauthLinkBanner ? (
            <div
              role={oauthLinkBanner.status === 'err' ? 'alert' : 'status'}
              className={`mb-5 flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs font-medium ${
                oauthLinkBanner.status === 'err'
                  ? 'border-red-200 bg-[#FEF2F2] text-[#DC2626]'
                  : 'border-[#FFD8BF] bg-[#FFF0E6] text-[#9A3412]'
              }`}
            >
              <div className="flex items-center gap-2">
                {oauthLinkBanner.status === 'linking' ? (
                  <RefreshCw className="h-4 w-4 shrink-0 animate-spin text-[#FF5500]" />
                ) : oauthLinkBanner.status === 'ok' ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-[#D9480F]" />
                ) : (
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                )}
                <span>{oauthLinkBanner.text}</span>
              </div>
              {oauthLinkBanner.status !== 'linking' ? (
                <button
                  type="button"
                  onClick={() => setOauthLinkBanner(null)}
                  aria-label={t.common.closeModalAria}
                  className="rounded-lg p-1 opacity-75 transition-opacity hover:opacity-100"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>
          ) : null}

          {!activeWorkspace ? (
            <div className="qg-card rounded-2xl p-8 text-center text-sm text-[#64748B]">
              {t.common.noWorkspace}
            </div>
          ) : activeTab === 'overview' ? (
            <OverviewView
              key={`overview-${workspaceKey}`}
              onNavigate={setActiveTab}
              onOpenProfile={() => setIsProfileOpen(true)}
            />
          ) : activeTab === 'cards' ? (
            <CardsView key={`cards-${workspaceKey}`} />
          ) : activeTab === 'forecast' ? (
            <ForecastView key={`forecast-${workspaceKey}`} onNavigate={setActiveTab} />
          ) : activeTab === 'buckets' ? (
            <BucketsGoalsView key={`buckets-${workspaceKey}`} />
          ) : activeTab === 'notes' ? (
            <NotesPlansView key={`notes-${workspaceKey}`} />
          ) : activeTab === 'open_finance' ? (
            <OpenFinanceView key={`open-finance-${workspaceKey}`} />
          ) : activeTab === 'intelligence' ? (
            <ReconciliationView
              key={`intelligence-${workspaceKey}`}
              onNavigate={setActiveTab}
            />
          ) : (
            <AccountsLedgerView key={`ledger-${workspaceKey}`} />
          )}
        </main>

        <footer className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 py-3.5 backdrop-blur-xs">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 px-4 text-[11px] text-[var(--text-secondary)] sm:px-6">
            <span>{t.brand.footerLeft}</span>
            <span className="font-num">{t.brand.footerRight}</span>
          </div>
        </footer>
      </div>
    </>
  );
}

export function App() {
  return (
    <I18nProvider>
      <ThemeProvider>
        <PrivacyProvider>
          <AuthProvider>
            <AppShell />
          </AuthProvider>
        </PrivacyProvider>
      </ThemeProvider>
    </I18nProvider>
  );
}

export default App;
