import { createApiClient } from '@tkk-music/api-client';
import type { TokenUpdate } from '@tkk-music/api-client';

const refreshTokenKey = 'tkk-music.refresh-token';
let memoryRefreshToken: string | undefined;

const readRefreshToken = (): string | undefined => {
  try {
    return window.localStorage.getItem(refreshTokenKey) ?? memoryRefreshToken;
  } catch {
    return memoryRefreshToken;
  }
};

const writeTokens = (tokens: TokenUpdate): void => {
  if (!('refreshToken' in tokens)) return;
  const refreshToken = tokens.refreshToken;
  memoryRefreshToken = refreshToken;
  try {
    if (refreshToken) window.localStorage.setItem(refreshTokenKey, refreshToken);
    else window.localStorage.removeItem(refreshTokenKey);
  } catch {
    // Keep the current session usable when browser storage is unavailable.
  }
};

export const hasRefreshToken = (): boolean => Boolean(readRefreshToken());

export const clearRefreshToken = (): void => {
  writeTokens({ refreshToken: undefined });
};

const configuredBaseUrl = import.meta.env.VITE_API_BASE_URL as string | undefined;
const baseUrl =
  configuredBaseUrl?.trim() ||
  (import.meta.env.DEV
    ? '/api'
    : typeof window === 'undefined'
      ? 'http://localhost:3000'
      : window.location.origin);

export const api = createApiClient({
  baseUrl,
  tokens: {
    getRefreshToken: readRefreshToken,
    setTokens: writeTokens,
  },
  timeoutMs: 15_000,
  retryAttempts: 1,
});

export const apiErrorMessage = (error: unknown): string => {
  if (error && typeof error === 'object' && 'status' in error) {
    const status = (error as { status: number | null }).status;
    if (status === 401) return 'Dane logowania są nieprawidłowe lub sesja wygasła.';
    if (status === 403) return 'To konto nie ma uprawnień do tej funkcji.';
    if (status !== null && status >= 500) return 'Serwer jest chwilowo niedostępny. Spróbuj ponownie.';
  }
  if (error && typeof error === 'object' && 'code' in error && (error as { code: unknown }).code === 'network') {
    return 'Nie można połączyć się z serwerem. Sprawdź połączenie i adres API.';
  }
  return error instanceof Error ? error.message : 'Wystąpił nieoczekiwany błąd.';
};
