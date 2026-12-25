import { AlertTriangle, EyeOff, Moon, Sun } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { UserTheme } from '../api/types';
import { useAuth } from '../context/AuthContext';
import { usePrivacy } from '../context/PrivacyContext';
import { useTheme } from '../context/ThemeContext';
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
  const { isAuthenticated, user, updatePreferences } = useAuth();
  const { isPrivacyMasked } = usePrivacy();
  const { theme, isDark, toggleThemeLocal } = useTheme();
  const { t } = useI18n();
  const avatarBtnRef = useRef<HTMLButtonElement | null>(null);

  const [syncingTheme, setSyncingTheme] = useState(false);
  const [themeErrorToast, setThemeErrorToast] = useState<string | null>(null);

  useEffect(() => {
    if (!themeErrorToast) {
      return undefined;
    }
    const timer = window.setTimeout(() => setThemeErrorToast(null), 4000);
    return () => window.clearTimeout(timer);
  }, [themeErrorToast]);

  const handleToggleTheme = async () => {
    if (syncingTheme) {
      return;
    }
    setThemeErrorToast(null);
    const nextTheme: UserTheme = theme === 'dark' ? 'light' : 'dark';

    if (!isAuthenticated) {
      toggleThemeLocal();
      return;
    }

    setSyncingTheme(true);
    try {
      await updatePreferences({ theme: nextTheme });
    } catch {
      setThemeErrorToast(t.theme.syncError);
    } finally {
      setSyncingTheme(false);
    }
  };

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
      case 'open_finance':
        return t.navigation.openFinance;
      case 'buckets':
        return t.navigation.buckets;
      case 'notes':
        return t.navigation.notes;
      case 'intelligence':
        return t.navigation.intelligence;
    }
  };

  return (
    <>
      <header className="sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-white/95 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
          {/* Left: QG Bank Brand Mark (adapts G letter to #F3F4F6 in dark mode) */}
          <button
            type="button"
            onClick={() => onSelectTab('overview')}
            className="flex shrink-0 items-center gap-2.5 text-left transition-opacity hover:opacity-90"
          >
            <img
              src={isDark ? '/qg-logo-dark.png' : '/qg-logo.png'}
              alt={t.brand.name}
              className="h-8 w-auto select-none object-contain"
            />
            <span className="font-display text-base font-bold tracking-tight text-[var(--text-primary)]">
              {t.brand.name}
            </span>
          </button>

          {/* Center: Clean Minimalist Underlined Tabs (Desktop) */}
          <nav
            aria-label={t.navigation.ariaLabel}
            className="hidden h-full items-center gap-0.5 lg:flex"
          >
            {NAV_TABS.map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => onSelectTab(tab.id)}
                  aria-current={active ? 'page' : undefined}
                  className={`relative flex h-full items-center px-2.5 text-[13px] font-medium whitespace-nowrap transition-colors ${
                    active
                      ? 'font-semibold text-[var(--text-primary)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span>{fullTabLabel(tab.id)}</span>
                  {active ? (
                    <span className="absolute right-2 bottom-0 left-2 h-[2.5px] rounded-full bg-[var(--accent-primary)]" />
                  ) : null}
                </button>
              );
            })}
          </nav>

          {/* Right: Circular User Avatar + Light/Dark Toggle immediately to its RIGHT */}
          <div className="flex shrink-0 items-center gap-2.5">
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

            <button
              type="button"
              onClick={() => void handleToggleTheme()}
              disabled={syncingTheme}
              aria-pressed={isDark}
              aria-label={isDark ? t.theme.switchToLightAria : t.theme.switchToDarkAria}
              title={isDark ? t.theme.switchToLightTitle : t.theme.switchToDarkTitle}
              className="group relative flex h-10 w-10 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-all hover:border-[var(--accent-primary)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-primary)] focus:outline-none focus:ring-3 focus:ring-[#FF5500]/25 disabled:opacity-60"
            >
              <Sun
                aria-hidden="true"
                className={`h-4 w-4 transition-all duration-300 ${
                  isDark
                    ? 'scale-100 rotate-0 opacity-100'
                    : 'pointer-events-none absolute scale-50 -rotate-90 opacity-0'
                }`}
              />
              <Moon
                aria-hidden="true"
                className={`h-4 w-4 transition-all duration-300 ${
                  !isDark
                    ? 'scale-100 rotate-0 opacity-100'
                    : 'pointer-events-none absolute scale-50 rotate-90 opacity-0'
                }`}
              />
            </button>
          </div>
        </div>
      </header>

      {themeErrorToast ? (
        <div
          role="alert"
          className="fixed top-20 right-4 z-50 flex items-center gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3.5 py-2.5 text-xs font-medium text-[#DC2626] shadow-lg"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>{themeErrorToast}</span>
        </div>
      ) : null}

      <ProfileDrawer
        isOpen={isProfileOpen}
        onClose={onCloseProfile}
        triggerRef={avatarBtnRef}
      />
    </>
  );
}
