import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type PropsWithChildren,
} from 'react';
import type { CurrentUser } from '@tkk-music/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { api, clearRefreshToken, hasRefreshToken } from '~/lib/api';

type AuthContextValue = {
  user: CurrentUser | null;
  isLoading: boolean;
  reloadUser: () => Promise<CurrentUser>;
  signOut: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: PropsWithChildren) {
  const queryClient = useQueryClient();
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const reloadUser = useCallback(async (): Promise<CurrentUser> => {
    const nextUser = await api.request('auth.session.me');
    queryClient.clear();
    setUser(nextUser);
    return nextUser;
  }, [queryClient]);

  useEffect(() => {
    let active = true;
    if (!hasRefreshToken()) {
      setIsLoading(false);
      return () => {
        active = false;
      };
    }

    void api
      .request('auth.session.me')
      .then(nextUser => {
        if (!active) return;
        setUser(nextUser);
      })
      .catch(error => {
        if (!active) return;
        if (
          error &&
          typeof error === 'object' &&
          'status' in error &&
          (error as { status: number | null }).status === 401
        ) {
          clearRefreshToken();
        }
        setUser(null);
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const signOut = useCallback(async (): Promise<void> => {
    try {
      if (hasRefreshToken()) await api.request('auth.session.logout');
    } finally {
      clearRefreshToken();
      api.cache.clear();
      queryClient.clear();
      setUser(null);
    }
  }, [queryClient]);

  return (
    <AuthContext value={{ user, isLoading, reloadUser, signOut }}>
      {children}
    </AuthContext>
  );
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used within AuthProvider');
  return value;
}
