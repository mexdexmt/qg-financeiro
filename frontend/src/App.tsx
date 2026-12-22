import { ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { TabNav, type AppTab } from './components/TabNav';
import { TopBar } from './components/TopBar';
import { AuthProvider, useAuth } from './context/AuthContext';
import { PrivacyProvider } from './context/PrivacyContext';
import { AccountsLedgerView } from './views/AccountsLedgerView';
import { AuthView } from './views/AuthView';
import { BucketsGoalsView } from './views/BucketsGoalsView';
import { CardsView } from './views/CardsView';
import { ForecastView } from './views/ForecastView';
import { OverviewView } from './views/OverviewView';

function AppShell() {
  const { isAuthenticated, isRestoring, activeWorkspace } = useAuth();
  const [activeTab, setActiveTab] = useState<AppTab>('overview');

  if (isRestoring) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 px-4 text-slate-300">
        <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-emerald-500/35 bg-emerald-500/10 text-emerald-400">
          <ShieldCheck className="h-5 w-5 animate-pulse" />
        </div>
        <p className="text-xs font-medium tracking-wide text-slate-400">
          Verifying banking session...
        </p>
      </div>
    );
  }

  if (!isAuthenticated) {
    return <AuthView />;
  }

  const workspaceKey = activeWorkspace?.id ?? 'none';

  return (
    <div className="flex min-h-screen flex-col">
      <TopBar />
      <TabNav activeTab={activeTab} onSelectTab={setActiveTab} />

      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6">
        {!activeWorkspace ? (
          <div className="bank-surface rounded-2xl p-8 text-center text-sm text-slate-400">
            No active workspace available for this account.
          </div>
        ) : activeTab === 'overview' ? (
          <OverviewView key={`overview-${workspaceKey}`} onNavigate={setActiveTab} />
        ) : activeTab === 'cards' ? (
          <CardsView key={`cards-${workspaceKey}`} />
        ) : activeTab === 'forecast' ? (
          <ForecastView key={`forecast-${workspaceKey}`} />
        ) : activeTab === 'buckets' ? (
          <BucketsGoalsView key={`buckets-${workspaceKey}`} />
        ) : (
          <AccountsLedgerView key={`ledger-${workspaceKey}`} />
        )}
      </main>

      <footer className="border-t border-slate-800/70 bg-[#0a0f1d]/80 py-3">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 px-4 text-[11px] text-slate-500 sm:px-6">
          <span>QG Financeiro · Double-Entry Personal &amp; Family Financial HQ</span>
          <span className="font-num">Integer-Cent Ledger · Zero Client Balance Mutation</span>
        </div>
      </footer>
    </div>
  );
}

export function App() {
  return (
    <PrivacyProvider>
      <AuthProvider>
        <AppShell />
      </AuthProvider>
    </PrivacyProvider>
  );
}

export default App;
