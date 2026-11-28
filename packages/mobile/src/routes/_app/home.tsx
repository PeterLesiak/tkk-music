import { createFileRoute } from '@tanstack/react-router';
import { useQuery, useQueries, useQueryClient } from '@tanstack/react-query';
import { ArrowDownIcon, ArrowUpIcon, CalendarRangeIcon, ChevronDownIcon, ListChevronsUpDownIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { SongSummary } from '@tkk-music/api-client';

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible';
import { Button } from '~/components/ui/button';
import { api, apiErrorMessage } from '~/lib/api';

export const Route = createFileRoute('/_app/home')({ component: Home });

const dateInWarsaw = (date: Date): string => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${value['year']}-${value['month']}-${value['day']}`;
};

const tomorrowInWarsaw = (): string => {
  const [year, month, day] = dateInWarsaw(new Date()).split('-').map(Number);
  return new Date(Date.UTC(year!, month! - 1, day! + 1)).toISOString().slice(0, 10);
};

const formatDuration = (durationMs: number | null): string => {
  if (!durationMs || durationMs < 0) return 'Czas nieznany';
  const minutes = Math.floor(durationMs / 60_000);
  const seconds = Math.floor((durationMs % 60_000) / 1_000);
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
};

function Home() {
  const scheduleQuery = useQuery({
    queryKey: ['schedule', 'dynamic'],
    queryFn: () => api.request('scheduling.dynamic.list'),
    refetchInterval: 60_000,
  });
  const queueQuery = useQuery({
    queryKey: ['queue', 'active'],
    queryFn: () => api.request('queue.list', { query: { status: ['allocated', 'playing'], limit: 100 } }),
    refetchInterval: 20_000,
  });
  const today = dateInWarsaw(new Date());
  const entries = (scheduleQuery.data ?? []).filter(entry => entry.scheduleDate.toISOString().slice(0, 10) === today);
  const queueByEntry = new Map<number, NonNullable<typeof queueQuery.data>['items']>();
  for (const item of queueQuery.data?.items ?? []) {
    if (item.dynamicScheduleEntryId === null) continue;
    const items = queueByEntry.get(item.dynamicScheduleEntryId) ?? [];
    items.push(item);
    queueByEntry.set(item.dynamicScheduleEntryId, items);
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-5">
      <div className="shrink-0">
        <div className="flex items-center justify-between">
          <div className="flex flex-col items-start">
            <span className="text-sm font-bold tracking-wider text-muted-foreground uppercase">
              {new Intl.DateTimeFormat('pl-PL', {
                timeZone: 'Europe/Warsaw',
                weekday: 'long',
                day: 'numeric',
                month: 'short',
              }).format(new Date())}
            </span>
            <h2 className="text-3xl font-bold tracking-tight">Harmonogram</h2>
          </div>
          <Button
            variant="ghost"
            size="icon-xl"
            aria-label="Odśwież harmonogram"
            onClick={() => void scheduleQuery.refetch()}
          >
            <ListChevronsUpDownIcon />
          </Button>
        </div>
      </div>

      <div className="scroll-fade-y relative flex-1 overflow-y-auto pb-28">
        {scheduleQuery.isPending ? (
          <p className="py-8 text-center text-sm text-muted-foreground">Pobieranie harmonogramu…</p>
        ) : scheduleQuery.isError ? (
          <p role="alert" className="rounded-lg border border-destructive/40 p-4 text-sm text-destructive">
            {apiErrorMessage(scheduleQuery.error)}
          </p>
        ) : entries.length === 0 ? (
          <div className="grid justify-items-center gap-2 rounded-lg border border-dashed p-8 text-center">
            <CalendarRangeIcon className="text-muted-foreground" />
            <p className="font-medium">Brak zaplanowanych bloków na dziś.</p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {entries.map(entry => {
              const block = entry.staticScheduleBlock;
              const songs = queueByEntry.get(entry.id) ?? [];
              return (
                <Collapsible key={entry.id} className="group bg-secondary grid gap-2 rounded-lg border p-3">
                  <CollapsibleTrigger className="flex w-full items-center gap-3 text-left">
                    <div className="grid min-w-20 text-xs font-medium tabular-nums text-muted-foreground">
                      <span>{block.startTime.slice(0, 5)}</span>
                      <span>{block.endTime.slice(0, 5)}</span>
                    </div>
                    <div className="grid min-w-0 flex-1">
                      <span className="truncate text-sm font-semibold">{block.label}</span>
                      <span className="text-xs text-muted-foreground">
                        {entry.status.code === 'in_progress' ? 'Teraz' : entry.status.code}
                        {block.endTime <= block.startTime ? ' · blok nocny' : ''}
                      </span>
                    </div>
                    <span className="text-xs text-muted-foreground">{songs.length} utw.</span>
                    <ChevronDownIcon size={18} className="transition group-data-open:rotate-180" />
                  </CollapsibleTrigger>
                  <CollapsibleContent className="grid gap-2 border-t pt-2">
                    {songs.length === 0 ? (
                      <p className="px-1 text-xs text-muted-foreground">Brak przypisanych utworów.</p>
                    ) : songs.map(item => (
                      <div key={item.id} className="flex min-w-0 items-center gap-2">
                        <img src="/music-thumbnail.png" alt="" className="size-8 rounded object-cover" />
                        <div className="grid min-w-0 flex-1">
                          <span className="truncate text-sm font-medium">{item.song.title}</span>
                          <span className="truncate text-xs text-muted-foreground">
                            {item.song.artists.map(artist => artist.displayName).join(', ') || 'Nieznany wykonawca'}
                          </span>
                        </div>
                        <span className="text-xs tabular-nums text-muted-foreground">{formatDuration(item.song.durationMs)}</span>
                      </div>
                    ))}
                  </CollapsibleContent>
                </Collapsible>
              );
            })}
            {queueQuery.isError && (
              <p className="text-xs text-muted-foreground">Nie udało się pobrać utworów w kolejce: {apiErrorMessage(queueQuery.error)}</p>
            )}
          </div>
        )}

        <VotingPanel />
      </div>
    </div>
  );
}

function VotingPanel() {
  const queryClient = useQueryClient();
  const [targetDate, setTargetDate] = useState('');
  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setTargetDate(tomorrowInWarsaw()), []);

  const pollQuery = useQuery({
    queryKey: ['voting', 'poll', targetDate],
    queryFn: () => api.request('voting.poll.get', { params: { date: targetDate } }),
    enabled: targetDate.length > 0,
    refetchInterval: 30_000,
  });
  const poll = pollQuery.data?.poll ?? null;
  const ballotQuery = useQuery({
    queryKey: ['voting', 'ballot', targetDate],
    queryFn: () => api.request('voting.ballot.get', { params: { date: targetDate } }),
    enabled: Boolean(poll),
  });
  const candidateQuery = useQuery({
    queryKey: ['voting', 'candidates', targetDate, search.trim()],
    queryFn: () => api.request('voting.candidates.search', {
      params: { date: targetDate },
      query: { q: search.trim(), limit: 20 },
    }),
    enabled: poll?.state === 'open' && search.trim().length > 1,
  });
  const resultQuery = useQuery({
    queryKey: ['voting', 'results', targetDate],
    queryFn: () => api.request('voting.results.get', { params: { date: targetDate } }),
    enabled: poll?.state === 'open' || poll?.state === 'filling' || poll?.state === 'closed',
    refetchInterval: poll?.state === 'open' ? 30_000 : false,
  });
  const selectedSongQueries = useQueries({
    queries: selectedIds.map(publicId => ({
      queryKey: ['songs', publicId],
      queryFn: () => api.request('songs.getByPublicId', { params: { publicId } }),
      enabled: Boolean(poll),
    })),
  });

  useEffect(() => {
    if (ballotQuery.data) setSelectedIds(ballotQuery.data.songPublicIds);
  }, [ballotQuery.data]);

  const selectedSongs = selectedSongQueries
    .map(query => query.data)
    .filter((song): song is SongSummary => song !== undefined);
  const savedIds = ballotQuery.data?.songPublicIds ?? [];
  const isDirty = selectedIds.join('|') !== savedIds.join('|');

  const saveBallot = async () => {
    setSaving(true);
    setError(null);
    try {
      const ballot = await api.request('voting.ballot.replace', {
        params: { date: targetDate },
        body: { songPublicIds: selectedIds },
      });
      queryClient.setQueryData(['voting', 'ballot', targetDate], ballot);
      await queryClient.invalidateQueries({ queryKey: ['voting', 'results', targetDate] });
    } catch (saveError) {
      setError(apiErrorMessage(saveError));
    } finally {
      setSaving(false);
    }
  };

  const addCandidate = (publicId: string) => {
    if (selectedIds.includes(publicId) || selectedIds.length >= (poll?.maxRankedSongs ?? 0)) return;
    setSelectedIds(current => [...current, publicId]);
  };

  const moveSelection = (index: number, offset: number) => {
    const destination = index + offset;
    if (destination < 0 || destination >= selectedIds.length) return;
    setSelectedIds(current => {
      const next = [...current];
      [next[index], next[destination]] = [next[destination]!, next[index]!];
      return next;
    });
  };

  return (
    <section className="mt-7 grid gap-4 rounded-xl border bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-xs font-bold tracking-wider text-accent uppercase">Głosowanie</p>
          <h3 className="text-lg font-semibold">Wybierz utwory na wybrany dzień</h3>
        </div>
        <input
          aria-label="Dzień głosowania"
          className="h-9 w-36 rounded-md border bg-background px-2 text-sm"
          type="date"
          value={targetDate}
          onChange={event => {
            setTargetDate(event.target.value);
            setSelectedIds([]);
            setSearch('');
            setError(null);
          }}
        />
      </div>

      {pollQuery.isPending ? (
        <p className="text-sm text-muted-foreground">Sprawdzanie głosowania…</p>
      ) : pollQuery.isError ? (
        <p role="alert" className="text-sm text-destructive">{apiErrorMessage(pollQuery.error)}</p>
      ) : !poll ? (
        <p className="text-sm text-muted-foreground">Na ten dzień nie ma aktywnego głosowania.</p>
      ) : (
        <>
          {poll.generationError && (
            <p role="alert" className="rounded-md border border-destructive/40 p-2 text-xs text-destructive">
              Błąd harmonogramu: {poll.generationError}
            </p>
          )}
          <p className="text-sm text-muted-foreground">
            {poll.state === 'open'
              ? `Uporządkuj maksymalnie ${poll.maxRankedSongs} propozycji. Głosowanie kończy się o ${poll.ballotCutoffAt.toLocaleTimeString('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit' })}.`
              : poll.state === 'closed'
                ? 'Głosowanie jest zamknięte. Poniżej znajdziesz końcowe wyniki.'
                : poll.state === 'filling'
                  ? 'Głosowanie zostało zamknięte. Przygotowujemy kolejkę.'
                  : 'Głosowanie jest niedostępne.'}
          </p>

          {poll.state === 'open' && (
            <>
              <label className="grid gap-2 text-sm font-medium">
                Szukaj utworu
                <input
                  className="h-10 rounded-md border bg-background px-3 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  value={search}
                  onChange={event => setSearch(event.target.value)}
                  placeholder="Tytuł lub wykonawca"
                  disabled={ballotQuery.isPending || ballotQuery.isError}
                />
              </label>
              {ballotQuery.isError && (
                <p role="alert" className="text-sm text-destructive">{apiErrorMessage(ballotQuery.error)}</p>
              )}
              {candidateQuery.isError && <p role="alert" className="text-sm text-destructive">{apiErrorMessage(candidateQuery.error)}</p>}
              {candidateQuery.isFetching && <p className="text-xs text-muted-foreground">Szukanie…</p>}
              {(candidateQuery.data?.items ?? []).map(song => {
                const selected = selectedIds.includes(song.publicId);
                const full = selectedIds.length >= poll.maxRankedSongs;
                return (
                  <div key={song.publicId} className="flex items-center gap-3 border-b pb-2 last:border-b-0">
                    <div className="grid min-w-0 flex-1">
                      <span className="truncate text-sm font-medium">{song.title}</span>
                      <span className="truncate text-xs text-muted-foreground">{song.artists.map(artist => artist.displayName).join(', ') || 'Nieznany wykonawca'}</span>
                    </div>
                    <Button size="sm" variant={selected ? 'secondary' : 'outline'} disabled={selected || full || ballotQuery.isPending || ballotQuery.isError} onClick={() => addCandidate(song.publicId)}>
                      {selected ? 'Dodano' : 'Dodaj'}
                    </Button>
                  </div>
                );
              })}

              <div className="grid gap-2">
                <p className="text-sm font-semibold">Twój ranking · {selectedIds.length}/{poll.maxRankedSongs}</p>
                {selectedIds.length === 0 ? (
                  <p className="text-xs text-muted-foreground">Dodaj utwory z wyników wyszukiwania.</p>
                ) : selectedIds.map((publicId, index) => {
                  const song =
                    selectedSongs.find(item => item.publicId === publicId) ??
                    candidateQuery.data?.items.find(item => item.publicId === publicId) ??
                    resultQuery.data?.items.find(item => item.song.publicId === publicId)?.song;
                  return (
                    <div key={publicId} className="flex min-w-0 items-center gap-2 rounded-md bg-secondary p-2">
                      <span className="w-5 text-center text-sm font-bold text-accent">{index + 1}</span>
                      <div className="grid min-w-0 flex-1">
                        <span className="truncate text-sm font-medium">{song?.title ?? `Utwór ${publicId.slice(0, 8)}`}</span>
                        <span className="truncate text-xs text-muted-foreground">{song?.artists.map(artist => artist.displayName).join(', ')}</span>
                      </div>
                      <Button size="icon-sm" variant="ghost" aria-label="Przesuń wyżej" disabled={index === 0} onClick={() => moveSelection(index, -1)}><ArrowUpIcon /></Button>
                      <Button size="icon-sm" variant="ghost" aria-label="Przesuń niżej" disabled={index === selectedIds.length - 1} onClick={() => moveSelection(index, 1)}><ArrowDownIcon /></Button>
                      <Button size="sm" variant="ghost" onClick={() => setSelectedIds(current => current.filter(id => id !== publicId))}>Usuń</Button>
                    </div>
                  );
                })}
                <Button disabled={!isDirty || saving || ballotQuery.isPending} onClick={() => void saveBallot()}>
                  {saving ? 'Zapisywanie…' : selectedIds.length === 0 && savedIds.length > 0 ? 'Wycofaj głos' : 'Zapisz ranking'}
                </Button>
              </div>
            </>
          )}

          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

          {resultQuery.data?.resultsAvailable && (
            <div className="grid gap-2 border-t pt-3">
              <p className="text-sm font-semibold">Wyniki</p>
              {resultQuery.data.items.slice(0, 10).map(item => (
                <div key={item.song.publicId} className="flex items-center gap-3 text-sm">
                  <span className="w-5 font-semibold tabular-nums">{item.rank}.</span>
                  <span className="min-w-0 flex-1 truncate">{item.song.title}</span>
                  <span className="text-xs text-muted-foreground">{item.totalPoints} pkt</span>
                  {item.selectedForQueue && <span className="text-xs text-accent">Kolejka</span>}
                </div>
              ))}
            </div>
          )}
          {resultQuery.isError && <p className="text-xs text-muted-foreground">{apiErrorMessage(resultQuery.error)}</p>}
        </>
      )}
    </section>
  );
}
