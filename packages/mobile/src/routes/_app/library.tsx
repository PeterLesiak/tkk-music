import { createFileRoute } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { SearchIcon } from 'lucide-react';
import { useDeferredValue, useState } from 'react';

import { Button } from '~/components/ui/button';
import { api, apiErrorMessage } from '~/lib/api';

export const Route = createFileRoute('/_app/library')({ component: Library });

const formatDuration = (durationMs: number | null): string => {
  if (!durationMs || durationMs <= 0) return '—';
  const minutes = Math.floor(durationMs / 60_000);
  const seconds = Math.floor((durationMs % 60_000) / 1_000);
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
};

function Library() {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [addingId, setAddingId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const searchTerm = useDeferredValue(search.trim());

  const songsQuery = useQuery({
    queryKey: ['songs', 'search', searchTerm],
    queryFn: () => api.request('songs.search', { query: { q: searchTerm, limit: 30 } }),
    enabled: searchTerm.length > 0,
  });
  const permissionsQuery = useQuery({
    queryKey: ['permissions', 'me'],
    queryFn: () => api.request('security.permissions.me'),
  });
  const canAddToQueue = permissionsQuery.data?.some(permission => permission.name === 'queue.manage') ?? false;

  const addToQueue = async (songPublicId: string) => {
    setAddingId(songPublicId);
    setMessage(null);
    setError(null);
    try {
      const item = await api.request('queue.enqueue', {
        body: { songPublicId },
        idempotencyKey: crypto.randomUUID(),
      });
      setMessage(`Dodano „${item.song.title}” do kolejki.`);
      await queryClient.invalidateQueries({ queryKey: ['queue'] });
    } catch (addError) {
      setError(apiErrorMessage(addError));
    } finally {
      setAddingId(null);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-5">
      <div>
        <p className="text-sm font-bold tracking-wider text-muted-foreground uppercase">Odkrywaj</p>
        <h2 className="text-3xl font-bold tracking-tight">Katalog</h2>
      </div>

      <label className="flex h-11 items-center gap-2 rounded-lg border bg-card px-3 focus-within:ring-2 focus-within:ring-ring">
        <SearchIcon size={18} className="text-muted-foreground" />
        <input
          className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          type="search"
          value={search}
          onChange={event => setSearch(event.target.value)}
          placeholder="Utwór, wykonawca lub album"
        />
      </label>

      {(message || error) && (
        <p role={error ? 'alert' : 'status'} className={`text-sm ${error ? 'text-destructive' : 'text-accent'}`}>
          {error ?? message}
        </p>
      )}

      <div className="scroll-fade-y flex-1 overflow-y-auto pb-24">
        {!searchTerm ? (
          <p className="py-8 text-center text-sm text-muted-foreground">Wpisz tytuł, wykonawcę lub album, aby wyszukać muzykę.</p>
        ) : songsQuery.isPending ? (
          <p className="py-8 text-center text-sm text-muted-foreground">Wyszukiwanie…</p>
        ) : songsQuery.isError ? (
          <p role="alert" className="py-8 text-center text-sm text-destructive">{apiErrorMessage(songsQuery.error)}</p>
        ) : songsQuery.data.items.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">Nie znaleziono utworów.</p>
        ) : (
          <div className="grid gap-2">
            {songsQuery.data.items.map(song => (
              <article key={song.publicId} className="flex min-w-0 items-center gap-3 rounded-lg border bg-card p-3">
                <img src="/music-thumbnail.png" alt="" className="size-12 rounded-md object-cover" />
                <div className="grid min-w-0 flex-1">
                  <span className="truncate text-sm font-semibold">{song.title}</span>
                  <span className="truncate text-xs text-muted-foreground">
                    {song.artists.map(artist => artist.displayName).join(', ') || 'Nieznany wykonawca'}
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {song.album?.title ?? 'Singiel'} · {formatDuration(song.durationMs)}
                  </span>
                </div>
                {canAddToQueue && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={addingId !== null}
                    onClick={() => void addToQueue(song.publicId)}
                  >
                    {addingId === song.publicId ? 'Dodaję…' : 'Dodaj'}
                  </Button>
                )}
              </article>
            ))}
            {!canAddToQueue && !permissionsQuery.isPending && (
              <p className="pt-2 text-center text-xs text-muted-foreground">
                To konto może przeglądać katalog, ale nie ma uprawnień do zarządzania kolejką.
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
