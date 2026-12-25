import {
  BookOpenCheck,
  CreditCard,
  Landmark,
  LayoutDashboard,
  NotebookPen,
  PieChart,
  SlidersHorizontal,
  TrendingUp,
} from 'lucide-react';
import type { ComponentType } from 'react';
import { useI18n } from '../i18n/I18nContext';

export type AppTab =
  | 'overview'
  | 'cards'
  | 'forecast'
  | 'ledger'
  | 'open_finance'
  | 'buckets'
  | 'notes'
  | 'intelligence';

export interface NavTabDefinition {
  id: AppTab;
  icon: ComponentType<{ className?: string }>;
}

export const NAV_TABS: readonly NavTabDefinition[] = [
  { id: 'overview', icon: LayoutDashboard },
  { id: 'cards', icon: CreditCard },
  { id: 'forecast', icon: TrendingUp },
  { id: 'ledger', icon: BookOpenCheck },
  { id: 'open_finance', icon: Landmark },
  { id: 'buckets', icon: PieChart },
  { id: 'notes', icon: NotebookPen },
  { id: 'intelligence', icon: SlidersHorizontal },
];

export function TabNav({
  activeTab,
  onSelectTab,
}: {
  activeTab: AppTab;
  onSelectTab: (tab: AppTab) => void;
}) {
  const { t } = useI18n();

  const labelFor = (id: AppTab): string => {
    switch (id) {
      case 'overview':
        return t.navigation.overviewShort;
      case 'cards':
        return t.navigation.cardsShort;
      case 'forecast':
        return t.navigation.forecastShort;
      case 'ledger':
        return t.navigation.ledgerShort;
      case 'open_finance':
        return t.navigation.openFinanceShort;
      case 'buckets':
        return t.navigation.bucketsShort;
      case 'notes':
        return t.navigation.notesShort;
      case 'intelligence':
        return t.navigation.intelligenceShort;
    }
  };

  return (
    <nav
      aria-label={t.navigation.ariaLabel}
      className="border-b border-[#E2E8F0] bg-white lg:hidden"
    >
      <div className="mx-auto flex max-w-6xl gap-1 overflow-x-auto px-4">
        {NAV_TABS.map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onSelectTab(tab.id)}
              aria-current={active ? 'page' : undefined}
              className={`relative flex shrink-0 items-center gap-1.5 px-3 py-3 text-xs font-medium transition-colors ${
                active ? 'text-[#111317]' : 'text-[#64748B] hover:text-[#111317]'
              }`}
            >
              <Icon className={`h-3.5 w-3.5 ${active ? 'text-[#FF5500]' : 'text-[#94A3B8]'}`} />
              <span>{labelFor(tab.id)}</span>
              {active ? (
                <span className="absolute right-1.5 bottom-0 left-1.5 h-0.5 rounded-full bg-[#FF5500]" />
              ) : null}
            </button>
          );
        })}
      </div>
    </nav>
  );
}
