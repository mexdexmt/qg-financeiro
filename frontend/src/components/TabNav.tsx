import { BookOpenCheck, CreditCard, LayoutDashboard, PieChart, TrendingUp } from 'lucide-react';
import type { ComponentType } from 'react';

export type AppTab = 'overview' | 'cards' | 'forecast' | 'ledger' | 'buckets';

interface TabItem {
  id: AppTab;
  label: string;
  shortLabel: string;
  icon: ComponentType<{ className?: string }>;
}

const TABS: readonly TabItem[] = [
  {
    id: 'overview',
    label: 'HQ Overview',
    shortLabel: 'Overview',
    icon: LayoutDashboard,
  },
  {
    id: 'cards',
    label: 'Credit Cards & Parcelas',
    shortLabel: 'Cards',
    icon: CreditCard,
  },
  {
    id: 'forecast',
    label: 'Cash-Flow Forecast',
    shortLabel: 'Forecast',
    icon: TrendingUp,
  },
  {
    id: 'ledger',
    label: 'Accounts & Ledger',
    shortLabel: 'Ledger',
    icon: BookOpenCheck,
  },
  {
    id: 'buckets',
    label: 'Buckets & Goals',
    shortLabel: 'Buckets',
    icon: PieChart,
  },
];

export function TabNav({
  activeTab,
  onSelectTab,
}: {
  activeTab: AppTab;
  onSelectTab: (tab: AppTab) => void;
}) {
  return (
    <nav
      aria-label="Primary banking navigation"
      className="border-b border-slate-800/80 bg-[#0d1424]/80"
    >
      <div className="mx-auto flex max-w-7xl gap-1 overflow-x-auto px-4 sm:px-6">
        {TABS.map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onSelectTab(tab.id)}
              aria-current={active ? 'page' : undefined}
              className={`relative flex shrink-0 items-center gap-2 px-4 py-3 text-xs font-medium transition-colors sm:text-sm ${
                active
                  ? 'text-emerald-300'
                  : 'text-slate-400 hover:bg-slate-800/40 hover:text-slate-200'
              }`}
            >
              <Icon className={`h-4 w-4 ${active ? 'text-emerald-400' : 'text-slate-500'}`} />
              <span className="hidden sm:inline">{tab.label}</span>
              <span className="sm:hidden">{tab.shortLabel}</span>
              {active ? (
                <span className="absolute right-2 bottom-0 left-2 h-0.5 rounded-full bg-emerald-400" />
              ) : null}
            </button>
          );
        })}
      </div>
    </nav>
  );
}
