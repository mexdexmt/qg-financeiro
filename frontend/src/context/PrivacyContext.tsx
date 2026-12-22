import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';

interface PrivacyContextValue {
  isPrivacyMasked: boolean;
  togglePrivacyMask: () => void;
  setPrivacyMasked: (masked: boolean) => void;
}

const PrivacyContext = createContext<PrivacyContextValue | null>(null);

export function PrivacyProvider({ children }: { children: ReactNode }) {
  const [isPrivacyMasked, setIsPrivacyMasked] = useState(false);

  const togglePrivacyMask = useCallback(() => {
    setIsPrivacyMasked((prev) => !prev);
  }, []);

  const setPrivacyMasked = useCallback((masked: boolean) => {
    setIsPrivacyMasked(masked);
  }, []);

  return (
    <PrivacyContext.Provider value={{ isPrivacyMasked, togglePrivacyMask, setPrivacyMasked }}>
      {children}
    </PrivacyContext.Provider>
  );
}

export function usePrivacy(): PrivacyContextValue {
  const ctx = useContext(PrivacyContext);
  if (!ctx) {
    throw new Error('usePrivacy must be used within a PrivacyProvider');
  }
  return ctx;
}
