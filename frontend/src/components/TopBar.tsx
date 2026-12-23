import { EyeOff } from 'lucide-react';
import { useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { usePrivacy } from '../context/PrivacyContext';
import { useI18n } from '../i18n/I18nContext';
import { ProfileDrawer } from './ProfileDrawer';
import { NAV_TABS, type AppTab } from './TabNav';

export function TopBar({
  activeTab,
  onSelectTab,
  isProfileOpen,
  onOpenProfile,
  onCloseProfile,
}: {
  activeTab: AppTab;
  onSelectTab: (tab: AppTab) => void;
  isProfileOpen: boolean;
  onOpenProfile: () => void;
  onCloseProfile: () => void;
}) {
  const { user } = useAuth();
  const { isPrivacyMasked } = usePrivacy();
  const { t } = useI18n();
  const avatarBtnRef = useRef<HTMLButtonElement | null>(null);

  const initials = (user?.display_name ?? 'QG')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');

  const fullTabLabel = (id: AppTab): string => {
    switch (id) {
      case 'overview':
        return t.navigation.overview;
      case 'cards':
        return t.navigation.cards;
      case 'forecast':
        return t.navigation.forecast;
      case 'ledger':
        return t.navigation.ledger;
      case 'buckets':
        return t.navigation.buckets;
    }
  };

  return (
    <>
      <header className="sticky top-0 z-30 border-b border-[#E2E8F0] bg-white/95 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
          {/* Left: QG Bank Brand Mark */}
          <button
            type="button"
            onClick={() => onSelectTab('overview')}
            className="flex shrink-0 items-center gap-2.5 text-left transition-opacity hover:opacity-90"
          >
            <img
              src="/qg-logo.png"
              alt={t.brand.name}
              className="h-8 w-auto select-none object-contain"
            />
            <span className="font-display text-base font-bold tracking-tight text-[#111317]">
              {t.brand.name}
            </span>
          </button>

          {/* Center: Clean Minimalist Underlined Tabs (Desktop) */}
          <nav
            aria-label={t.navigation.ariaLabel}
            className="hidden h-full items-center gap-1 lg:flex"
          >
            {NAV_TABS.map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => onSelectTab(tab.id)}
                  aria-current={active ? 'page' : undefined}
                  className={`relative flex h-full items-center px-3.5 text-[13px] font-medium whitespace-nowrap transition-colors ${
                    active
                      ? 'font-semibold text-[#111317]'
                      : 'text-[#64748B] hover:text-[#111317]'
                  }`}
                >
                  <span>{fullTabLabel(tab.id)}</span>
                  {active ? (
                    <span className="absolute right-2.5 bottom-0 left-2.5 h-[2.5px] rounded-full bg-[#FF5500]" />
                  ) : null}
                </button>
              );
            })}
          </nav>

          {/* Right: Single Accessible User Avatar Trigger Button */}
          <div className="flex shrink-0 items-center">
            <button
              ref={avatarBtnRef}
              type="button"
              onClick={onOpenProfile}
              aria-haspopup="dialog"
              aria-expanded={isProfileOpen}
              aria-controls="profile-overlay-drawer"
              aria-label={t.profile.openDrawerAria}
              title={
                isPrivacyMasked
                  ? `${user?.display_name ?? t.brand.name} · ${t.profile.privacyActiveTooltip}`
                  : user?.display_name ?? t.profile.openDrawerAria
              }
              className={`relative flex h-10 w-10 items-center justify-center rounded-full border-2 font-display text-xs font-bold transition-all focus:outline-none focus:ring-3 focus:ring-[#FF5500]/25 ${
                isProfileOpen
                  ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F] shadow-xs'
                  : 'border-[#FFD8BF] bg-[#FFF0E6] text-[#D9480F] hover:border-[#FF5500]'
              }`}
            >
              <span>{initials || 'QG'}</span>
              {isPrivacyMasked ? (
                <span
                  aria-hidden="true"
                  className="absolute -right-0.5 -bottom-0.5 flex h-4 w-4 items-center justify-center rounded-full border-2 border-white bg-[#FF5500] text-white"
                >
                  <EyeOff className="h-2.5 w-2.5" />
                </span>
              ) : null}
            </button>
          </div>
        </div>
      </header>

      <ProfileDrawer
        isOpen={isProfileOpen}
        onClose={onCloseProfile}
        triggerRef={avatarBtnRef}
      />
    </>
  );
}
