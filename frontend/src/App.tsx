import { useState } from 'react';
import { InteractiveBackground } from './components/InteractiveBackground';
import { TabNav, type AppTab } from './components/TabNav';
import { TopBar } from './components/TopBar';
import { AuthProvider, useAuth } from './context/AuthContext';
import { PrivacyProvider } from './context/PrivacyContext';
import { ThemeProvider, useTheme } from './context/ThemeContext';
import { I18nProvider, useI18n } from './i18n/I18nContext';
import { AccountsLedgerView } from './views/AccountsLedgerView';
import { AuthView } from './views/AuthView';
import { BucketsGoalsView } from './views/BucketsGoalsView';
import { CardsView } from './views/CardsView';
import { ForecastView } from './views/ForecastView';
import { NotesPlansView } from './views/NotesPlansView';
import { OverviewView } from './views/OverviewView';

function AppShell() {
  const { isAuthenticated, isRestoring, activeWorkspace } = useAuth();
  const { isDark } = useTheme();
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<AppTab>('overview');
  const [isProfileOpen, setIsProfileOpen] = useState(false);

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
            <ForecastView key={`forecast-${workspaceKey}`} />
          ) : activeTab === 'buckets' ? (
            <BucketsGoalsView key={`buckets-${workspaceKey}`} />
          ) : activeTab === 'notes' ? (
            <NotesPlansView key={`notes-${workspaceKey}`} />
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
