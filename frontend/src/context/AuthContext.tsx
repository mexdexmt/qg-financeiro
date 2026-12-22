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
import type { AuthUser, LoginRequest, RegisterRequest, Workspace } from '../api/types';

const SESSION_STORAGE_KEY = 'qg_financeiro_session_v1';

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
  sessionNotice: string | null;
  clearSessionNotice: () => void;
  login: (payload: LoginRequest) => Promise<void>;
  register: (payload: RegisterRequest) => Promise<void>;
  logout: (notice?: string) => void;
  selectWorkspace: (workspaceId: string) => void;
  refreshWorkspaces: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [isRestoring, setIsRestoring] = useState(true);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);

  const clearSessionState = useCallback((notice?: string) => {
    setApiAccessToken(null);
    writeStoredSession(null);
    setToken(null);
    setUser(null);
    setWorkspaces([]);
    setActiveWorkspaceId(null);
    setSessionNotice(notice ?? null);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      clearSessionState('Your banking session expired or was revoked. Please sign in again.');
    });
    return () => {
      setUnauthorizedHandler(null);
    };
  }, [clearSessionState]);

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
        const wsResp = await api.getWorkspacesMe();
        if (cancelled) {
          return;
        }
        const preferred =
          saved.active_workspace_id &&
          wsResp.workspaces.some((w) => w.id === saved.active_workspace_id)
            ? saved.active_workspace_id
            : wsResp.default_workspace_id || wsResp.workspaces[0]?.id || null;

        setToken(saved.access_token);
        setUser(saved.user);
        setWorkspaces(wsResp.workspaces);
        setActiveWorkspaceId(preferred);
        writeStoredSession({
          access_token: saved.access_token,
          user: saved.user,
          active_workspace_id: preferred ?? undefined,
        });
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
  }, [clearSessionState]);

  const login = useCallback(async (payload: LoginRequest) => {
    setSessionNotice(null);
    const loginResp = await api.login(payload);
    setApiAccessToken(loginResp.access_token);
    try {
      const wsResp = await api.getWorkspacesMe();
      const chosenId = wsResp.default_workspace_id || wsResp.workspaces[0]?.id || null;
      setToken(loginResp.access_token);
      setUser(loginResp.user);
      setWorkspaces(wsResp.workspaces);
      setActiveWorkspaceId(chosenId);
      writeStoredSession({
        access_token: loginResp.access_token,
        user: loginResp.user,
        active_workspace_id: chosenId ?? undefined,
      });
    } catch (err) {
      setApiAccessToken(null);
      writeStoredSession(null);
      throw err;
    }
  }, []);

  const register = useCallback(async (payload: RegisterRequest) => {
    setSessionNotice(null);
    const regResp = await api.register(payload);
    setApiAccessToken(regResp.access_token);
    try {
      const wsResp = await api.getWorkspacesMe();
      const wsList =
        wsResp.workspaces.length > 0 ? wsResp.workspaces : [regResp.default_workspace];
      const chosenId =
        wsResp.default_workspace_id || regResp.default_workspace.id || wsList[0]?.id || null;

      setToken(regResp.access_token);
      setUser(regResp.user);
      setWorkspaces(wsList);
      setActiveWorkspaceId(chosenId);
      writeStoredSession({
        access_token: regResp.access_token,
        user: regResp.user,
        active_workspace_id: chosenId ?? undefined,
      });
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        clearSessionState(
          'Your banking session expired or was revoked. Please sign in again.',
        );
        throw err;
      }
      const fallbackList = [regResp.default_workspace];
      setToken(regResp.access_token);
      setUser(regResp.user);
      setWorkspaces(fallbackList);
      setActiveWorkspaceId(regResp.default_workspace.id);
      writeStoredSession({
        access_token: regResp.access_token,
        user: regResp.user,
        active_workspace_id: regResp.default_workspace.id,
      });
    }
  }, [clearSessionState]);

  const logout = useCallback(
    (notice?: string) => {
      clearSessionState(notice);
    },
    [clearSessionState],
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

  const refreshWorkspaces = useCallback(async () => {
    if (!token) {
      return;
    }
    const wsResp = await api.getWorkspacesMe();
    setWorkspaces(wsResp.workspaces);
    if (!activeWorkspaceId || !wsResp.workspaces.some((w) => w.id === activeWorkspaceId)) {
      const nextId = wsResp.default_workspace_id || wsResp.workspaces[0]?.id || null;
      setActiveWorkspaceId(nextId);
    }
  }, [activeWorkspaceId, token]);

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === activeWorkspaceId) ?? workspaces[0] ?? null,
    [activeWorkspaceId, workspaces],
  );

  const canWrite = useMemo(
    () => activeWorkspace?.role === 'OWNER' || activeWorkspace?.role === 'PARTNER',
    [activeWorkspace],
  );

  const clearSessionNotice = useCallback(() => {
    setSessionNotice(null);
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
        sessionNotice,
        clearSessionNotice,
        login,
        register,
        logout,
        selectWorkspace,
        refreshWorkspaces,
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
