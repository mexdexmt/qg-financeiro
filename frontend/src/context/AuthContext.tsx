import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  ApiClientError,
  api,
  setApiAccessToken,
  setUnauthorizedHandler,
} from '../api/client';
import type {
  AuthUser,
  HomeModuleConfig,
  LoginRequest,
  RegisterRequest,
  UpdatePreferencesRequest,
  UserPreferences,
  Workspace,
} from '../api/types';
import { useI18n } from '../i18n/I18nContext';
import { usePrivacy } from './PrivacyContext';
import { useTheme } from './ThemeContext';

const SESSION_STORAGE_KEY = 'qg_bank_session_v1';

export const DEFAULT_HOME_MODULES: readonly HomeModuleConfig[] = [
  { module_id: 'wealth_hero', visible: true, order: 0 },
  { module_id: 'accounts_assets', visible: true, order: 1 },
  { module_id: 'cards_summary', visible: true, order: 2 },
  { module_id: 'long_term_planning', visible: true, order: 3 },
  { module_id: 'yield_simulator', visible: true, order: 4 },
  { module_id: 'recent_activity', visible: true, order: 5 },
];

function cloneDefaultHomeModules(): HomeModuleConfig[] {
  return DEFAULT_HOME_MODULES.map((m) => ({ ...m }));
}

function normalizeHomeModules(modules: HomeModuleConfig[] | undefined): HomeModuleConfig[] {
  if (!Array.isArray(modules) || modules.length !== DEFAULT_HOME_MODULES.length) {
    return cloneDefaultHomeModules();
  }
  return [...modules].sort((a, b) => a.order - b.order);
}

interface StoredSession {
  access_token: string;
  user: AuthUser;
  active_workspace_id?: string;
}

function readStoredSession(): StoredSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<StoredSession>;
    if (
      typeof parsed.access_token === 'string' &&
      parsed.access_token.length > 0 &&
      parsed.user &&
      typeof parsed.user.id === 'string' &&
      typeof parsed.user.email === 'string' &&
      typeof parsed.user.display_name === 'string'
    ) {
      return {
        access_token: parsed.access_token,
        user: parsed.user,
        active_workspace_id:
          typeof parsed.active_workspace_id === 'string' ? parsed.active_workspace_id : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writeStoredSession(session: StoredSession | null): void {
  try {
    if (!session) {
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
      return;
    }
    sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Ignore storage quota errors in restricted browser contexts
  }
}

interface AuthContextValue {
  isAuthenticated: boolean;
  isRestoring: boolean;
  user: AuthUser | null;
  workspaces: Workspace[];
  activeWorkspace: Workspace | null;
  canWrite: boolean;
  homeModules: HomeModuleConfig[];
  sessionExpired: boolean;
  clearSessionNotice: () => void;
  login: (payload: LoginRequest) => Promise<void>;
  register: (payload: RegisterRequest) => Promise<void>;
  logout: (expired?: boolean) => Promise<void>;
  selectWorkspace: (workspaceId: string) => void;
  refreshProfile: (preferredWorkspaceId?: string) => Promise<void>;
  updateDisplayName: (displayName: string) => Promise<void>;
  updatePreferences: (patch: UpdatePreferencesRequest) => Promise<void>;
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const { locale, setLocale } = useI18n();
  const { isPrivacyMasked, setPrivacyMasked } = usePrivacy();
  const { theme, setThemeLocal } = useTheme();

  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [homeModules, setHomeModules] = useState<HomeModuleConfig[]>(cloneDefaultHomeModules);
  const [isRestoring, setIsRestoring] = useState(true);
  const [sessionExpired, setSessionExpired] = useState(false);

  const applyPreferences = useCallback(
    (prefs: UserPreferences) => {
      if (prefs.locale === 'pt-BR' || prefs.locale === 'en-US') {
        setLocale(prefs.locale);
      }
      if (prefs.theme === 'light' || prefs.theme === 'dark') {
        setThemeLocal(prefs.theme);
      }
      setPrivacyMasked(Boolean(prefs.hide_values));
      setHomeModules(normalizeHomeModules(prefs.home_modules));
    },
    [setLocale, setThemeLocal, setPrivacyMasked],
  );

  const clearSessionState = useCallback(
    (expired = false) => {
      setApiAccessToken(null);
      writeStoredSession(null);
      setToken(null);
      setUser(null);
      setWorkspaces([]);
      setActiveWorkspaceId(null);
      setHomeModules(cloneDefaultHomeModules());
      setPrivacyMasked(false);
      setSessionExpired(expired);
    },
    [setPrivacyMasked],
  );

  useEffect(() => {
    setUnauthorizedHandler(() => {
      clearSessionState(true);
    });
    return () => {
      setUnauthorizedHandler(null);
    };
  }, [clearSessionState]);

  const hydrateFromMe = useCallback(
    async (
      accessToken: string,
      fallbackUser: AuthUser,
      preferredWorkspaceId?: string,
    ): Promise<{ user: AuthUser; workspaces: Workspace[]; workspaceId: string | null }> => {
      try {
        const meResp = await api.getMe();
        applyPreferences(meResp.preferences);
        const chosenId =
          preferredWorkspaceId && meResp.workspaces.some((w) => w.id === preferredWorkspaceId)
            ? preferredWorkspaceId
            : meResp.workspaces[0]?.id ?? null;

        setToken(accessToken);
        setUser(meResp.user);
        setWorkspaces(meResp.workspaces);
        setActiveWorkspaceId(chosenId);
        writeStoredSession({
          access_token: accessToken,
          user: meResp.user,
          active_workspace_id: chosenId ?? undefined,
        });
        return { user: meResp.user, workspaces: meResp.workspaces, workspaceId: chosenId };
      } catch (err) {
        if (err instanceof ApiClientError && err.status === 401) {
          throw err;
        }
        // Graceful fallback to M1 /workspaces/me if /me is unavailable on an older backend
        const wsResp = await api.getWorkspacesMe();
        const chosenId =
          preferredWorkspaceId && wsResp.workspaces.some((w) => w.id === preferredWorkspaceId)
            ? preferredWorkspaceId
            : wsResp.default_workspace_id || wsResp.workspaces[0]?.id || null;

        setToken(accessToken);
        setUser(fallbackUser);
        setWorkspaces(wsResp.workspaces);
        setActiveWorkspaceId(chosenId);
        setHomeModules(cloneDefaultHomeModules());
        writeStoredSession({
          access_token: accessToken,
          user: fallbackUser,
          active_workspace_id: chosenId ?? undefined,
        });
        return { user: fallbackUser, workspaces: wsResp.workspaces, workspaceId: chosenId };
      }
    },
    [applyPreferences],
  );

  useEffect(() => {
    let cancelled = false;

    async function restore() {
      const saved = readStoredSession();
      if (!saved) {
        if (!cancelled) {
          setIsRestoring(false);
        }
        return;
      }

      setApiAccessToken(saved.access_token);
      try {
        await hydrateFromMe(saved.access_token, saved.user, saved.active_workspace_id);
      } catch {
        if (!cancelled) {
          clearSessionState();
        }
      } finally {
        if (!cancelled) {
          setIsRestoring(false);
        }
      }
    }

    void restore();
    return () => {
      cancelled = true;
    };
  }, [clearSessionState, hydrateFromMe]);

  const login = useCallback(
    async (payload: LoginRequest) => {
      setSessionExpired(false);
      const loginResp = await api.login(payload);
      setApiAccessToken(loginResp.access_token);
      try {
        await hydrateFromMe(loginResp.access_token, loginResp.user);
      } catch (err) {
        setApiAccessToken(null);
        writeStoredSession(null);
        throw err;
      }
    },
    [hydrateFromMe],
  );

  const register = useCallback(
    async (payload: RegisterRequest) => {
      setSessionExpired(false);
      const regResp = await api.register(payload);
      setApiAccessToken(regResp.access_token);
      try {
        await hydrateFromMe(regResp.access_token, regResp.user, regResp.default_workspace.id);
      } catch (err) {
        if (err instanceof ApiClientError && err.status === 401) {
          clearSessionState(true);
          throw err;
        }
        const fallbackList = [regResp.default_workspace];
        setToken(regResp.access_token);
        setUser(regResp.user);
        setWorkspaces(fallbackList);
        setActiveWorkspaceId(regResp.default_workspace.id);
        setHomeModules(cloneDefaultHomeModules());
        writeStoredSession({
          access_token: regResp.access_token,
          user: regResp.user,
          active_workspace_id: regResp.default_workspace.id,
        });
      }
    },
    [clearSessionState, hydrateFromMe],
  );

  const logout = useCallback(
    async (expired = false) => {
      if (token && !expired) {
        try {
          await api.logoutServer();
        } catch {
          // Always clear local session even if network or token revocation fails
        }
      }
      clearSessionState(expired);
    },
    [token, clearSessionState],
  );

  const selectWorkspace = useCallback(
    (workspaceId: string) => {
      if (!workspaces.some((w) => w.id === workspaceId)) {
        return;
      }
      setActiveWorkspaceId(workspaceId);
      if (token && user) {
        writeStoredSession({
          access_token: token,
          user,
          active_workspace_id: workspaceId,
        });
      }
    },
    [token, user, workspaces],
  );

  const refreshProfile = useCallback(
    async (preferredWorkspaceId?: string) => {
      if (!token || !user) {
        return;
      }
      await hydrateFromMe(token, user, preferredWorkspaceId ?? activeWorkspaceId ?? undefined);
    },
    [token, user, activeWorkspaceId, hydrateFromMe],
  );

  const updateDisplayName = useCallback(
    async (displayName: string) => {
      const res = await api.updateMe({ display_name: displayName.trim() });
      setUser(res.user);
      if (token) {
        writeStoredSession({
          access_token: token,
          user: res.user,
          active_workspace_id: activeWorkspaceId ?? undefined,
        });
      }
    },
    [token, activeWorkspaceId],
  );

  const updatePreferences = useCallback(
    async (patch: UpdatePreferencesRequest) => {
      const prevLocale = locale;
      const prevHide = isPrivacyMasked;
      const prevModules = homeModules;
      const prevTheme = theme;

      // Optimistic UI update
      if (patch.locale !== undefined) {
        setLocale(patch.locale);
      }
      if (patch.theme !== undefined) {
        setThemeLocal(patch.theme);
      }
      if (patch.hide_values !== undefined) {
        setPrivacyMasked(patch.hide_values);
      }
      if (patch.home_modules !== undefined) {
        setHomeModules(normalizeHomeModules(patch.home_modules));
      }

      try {
        const saved = await api.updatePreferences(patch);
        applyPreferences(saved);
      } catch (err) {
        // Roll back to previous snapshot on failure
        setLocale(prevLocale);
        setThemeLocal(prevTheme);
        setPrivacyMasked(prevHide);
        setHomeModules(prevModules);
        throw err;
      }
    },
    [
      locale,
      isPrivacyMasked,
      homeModules,
      theme,
      setLocale,
      setThemeLocal,
      setPrivacyMasked,
      applyPreferences,
    ],
  );

  const changePassword = useCallback(
    async (currentPassword: string, newPassword: string) => {
      const res = await api.changePassword({
        current_password: currentPassword,
        new_password: newPassword,
      });
      setApiAccessToken(res.access_token);
      setToken(res.access_token);
      if (user) {
        writeStoredSession({
          access_token: res.access_token,
          user,
          active_workspace_id: activeWorkspaceId ?? undefined,
        });
      }
    },
    [user, activeWorkspaceId],
  );

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === activeWorkspaceId) ?? workspaces[0] ?? null,
    [activeWorkspaceId, workspaces],
  );

  const canWrite = useMemo(
    () => activeWorkspace?.role === 'OWNER' || activeWorkspace?.role === 'PARTNER',
    [activeWorkspace],
  );

  const clearSessionNotice = useCallback(() => {
    setSessionExpired(false);
  }, []);

  return (
    <AuthContext.Provider
      value={{
        isAuthenticated: Boolean(token && user),
        isRestoring,
        user,
        workspaces,
        activeWorkspace,
        canWrite,
        homeModules,
        sessionExpired,
        clearSessionNotice,
        login,
        register,
        logout,
        selectWorkspace,
        refreshProfile,
        updateDisplayName,
        updatePreferences,
        changePassword,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}
