import { createFileRoute, Outlet } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import type { AuthMethod, CredentialMethod } from '@tkk-music/api-client';

import { StickyPlayer } from '~/components/sticky-player';
import { NavigationBar } from '~/components/navigation-bar';
import { useAuth } from '~/components/auth-provider';
import { Button } from '~/components/ui/button';
import { api, apiErrorMessage } from '~/lib/api';

export const Route = createFileRoute('/_app')({
  component: RouteComponent,
  notFoundComponent: NotFoundComponent,
});

function RouteComponent() {
  const { user, isLoading } = useAuth();

  if (isLoading) {
    return (
      <main className="grid h-dvh place-items-center px-6 text-center text-sm text-muted-foreground">
        Łączenie z kontem…
      </main>
    );
  }

  if (!user) return <LoginScreen />;

  return (
    <div className="relative flex h-dvh flex-col overflow-hidden">
      <div className="pointer-events-none absolute top-0 left-0 z-0 h-1/3 w-full bg-linear-to-b from-zinc-700/20 to-transparent"></div>

      <StickyPlayer className="z-10 shrink-0" />

      <div className="flex flex-1 flex-col overflow-hidden px-4 pt-2">
        <Outlet />
      </div>

      <NavigationBar />
    </div>
  );
}

type LoginAttempt = { id: string; method: CredentialMethod } | null;

const credentialMethod = (method: AuthMethod): CredentialMethod => {
  if (method === 'password' || method === 'totp' || method === 'recovery_code') return method;
  throw new Error('Ta metoda logowania nie jest dostępna w aplikacji.');
};

const credentialLabel = (method: CredentialMethod): string => {
  if (method === 'totp') return 'Kod z aplikacji uwierzytelniającej';
  if (method === 'recovery_code') return 'Kod odzyskiwania';
  return 'Hasło';
};

function LoginScreen() {
  const { reloadUser } = useAuth();
  const navigate = Route.useNavigate();
  const [identity, setIdentity] = useState('');
  const [value, setValue] = useState('');
  const [attempt, setAttempt] = useState<LoginAttempt>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    let currentAttempt = attempt;

    try {
      if (!currentAttempt) {
        const cleanIdentity = identity.trim();
        const identityBody = cleanIdentity.includes('@')
          ? { email: cleanIdentity }
          : { username: cleanIdentity };
        const started = await api.request('auth.login.start', {
          body: { ...identityBody, nonce: crypto.randomUUID() },
        });
        const firstMethod = started.methods[0];
        if (!firstMethod) throw new Error('Konto nie ma dostępnej metody logowania.');
        currentAttempt = { id: started.id, method: credentialMethod(firstMethod.code) };
        setAttempt(currentAttempt);
      }

      const result = await api.request('auth.login.continue', {
        params: { id: currentAttempt.id },
        body: { method: currentAttempt.method, value },
      });

      if ('methods' in result) {
        const nextMethod = result.methods[0];
        if (!nextMethod) throw new Error('Nie otrzymano kolejnego kroku logowania.');
        setAttempt({ id: currentAttempt.id, method: credentialMethod(nextMethod.code) });
        setValue('');
        return;
      }

      setAttempt(null);
      await reloadUser();
      await navigate({ to: '/home' });
    } catch (submitError) {
      if (currentAttempt && attempt === null) setAttempt(null);
      setError(apiErrorMessage(submitError));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="grid h-dvh place-items-center overflow-y-auto px-5 py-10">
      <form onSubmit={submit} className="bg-card grid w-full max-w-sm gap-5 rounded-xl border p-6 shadow-lg">
        <div className="grid gap-1">
          <span className="text-xs font-bold tracking-widest text-accent uppercase">TKK Music</span>
          <h1 className="text-2xl font-semibold">Zaloguj się</h1>
          <p className="text-sm text-muted-foreground">
            {attempt ? `Podaj: ${credentialLabel(attempt.method).toLowerCase()}.` : 'Zaloguj się na konto TKK Music.'}
          </p>
        </div>

        {!attempt && (
          <label className="grid gap-2 text-sm font-medium">
            Nazwa użytkownika lub e-mail
            <input
              autoComplete="username"
              className="h-11 rounded-md border bg-background px-3 outline-none focus-visible:ring-2 focus-visible:ring-ring"
              value={identity}
              onChange={event => setIdentity(event.target.value)}
              required
            />
          </label>
        )}

        <label className="grid gap-2 text-sm font-medium">
          {credentialLabel(attempt?.method ?? 'password')}
          <input
            autoComplete={attempt?.method === 'password' || !attempt ? 'current-password' : 'one-time-code'}
            className="h-11 rounded-md border bg-background px-3 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            type={attempt?.method === 'password' || !attempt ? 'password' : 'text'}
            value={value}
            onChange={event => setValue(event.target.value)}
            required
          />
        </label>

        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

        <Button type="submit" className="h-11" disabled={submitting}>
          {submitting ? 'Logowanie…' : 'Zaloguj się'}
        </Button>

        {attempt && (
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setAttempt(null);
              setValue('');
              setError(null);
            }}
          >
            Zmień konto
          </Button>
        )}
      </form>
    </main>
  );
}

function NotFoundComponent() {
  return <p>Not Found</p>;
}
