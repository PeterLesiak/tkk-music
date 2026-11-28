import type { ComponentProps } from 'react';
import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { ListMusicIcon, PauseIcon, PlayIcon } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { cn } from 'cn';

import { Progress, ProgressIndicator, ProgressTrack } from '~/components/ui/progress';
import { Button } from '~/components/ui/button';
import { api, apiErrorMessage } from '~/lib/api';

export function StickyPlayer({ className, ...props }: ComponentProps<'div'>) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const queueQuery = useQuery({
    queryKey: ['queue', 'playing'],
    queryFn: () => api.request('queue.list', { query: { status: 'playing', limit: 1 } }),
    refetchInterval: 15_000,
  });
  const currentItem = queueQuery.data?.items[0];
  const audioUrl = currentItem?.song.audioFiles.find(file => file.isPrimary)?.url ?? currentItem?.song.audioFiles[0]?.url ?? '';

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.pause();
    audio.removeAttribute('src');
    if (audioUrl) {
      audio.src = audioUrl;
      audio.load();
    }
    setIsPlaying(false);
    setProgress(0);
    setPlaybackError(null);
  }, [audioUrl]);

  const togglePlayback = async () => {
    const audio = audioRef.current;
    if (!audio || !audioUrl) return;
    setPlaybackError(null);
    if (audio.paused) {
      try {
        await audio.play();
      } catch {
        setPlaybackError('Nie można odtworzyć tego pliku audio.');
      }
    } else {
      audio.pause();
    }
  };

  return (
    <div className={cn('sticky top-0 z-50 px-4 py-4', className)} {...props}>
      <div className="grid overflow-hidden rounded-md border-t border-r border-l bg-neutral-800/70 backdrop-blur-lg">
        <div className="flex items-center p-3">
          <div className="relative flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-sm">
            <img src="/music-thumbnail.png" alt="" className="aspect-square" />
            {isPlaying && (
              <div className="absolute right-1 bottom-1 flex items-end gap-0.5 text-white/90">
                <div className="equalizer-1 w-0.5 rounded-t-sm bg-current" />
                <div className="equalizer-2 w-0.5 rounded-t-sm bg-current" />
                <div className="equalizer-3 w-0.5 rounded-t-sm bg-current" />
              </div>
            )}
          </div>

          <div className="ml-3 grid min-w-0 flex-1 overflow-hidden">
            <span className="truncate text-sm font-semibold">
              {currentItem?.song.title ?? (queueQuery.isError ? 'Nie można pobrać odtwarzania' : 'Brak aktywnego utworu')}
            </span>
            <span className="truncate text-xs text-neutral-300">
              {currentItem?.song.artists.map(artist => artist.displayName).join(', ') || (queueQuery.isFetching ? 'Łączenie z kolejką…' : 'TKK Music')}
            </span>
            {playbackError && <span role="alert" className="truncate text-[10px] text-red-300">{playbackError}</span>}
            {queueQuery.isError && <span className="truncate text-[10px] text-red-300">{apiErrorMessage(queueQuery.error)}</span>}
          </div>

          <Button
            variant="ghost"
            size="icon-lg"
            aria-label={isPlaying ? 'Wstrzymaj' : 'Odtwórz'}
            disabled={!audioUrl}
            onClick={() => void togglePlayback()}
          >
            {isPlaying ? <PauseIcon /> : <PlayIcon />}
          </Button>
          <Link to="/library" aria-label="Otwórz katalog" className="ml-1 grid size-9 place-items-center rounded-md hover:bg-white/10">
            <ListMusicIcon size={20} />
          </Link>
        </div>

        <Progress value={progress}>
          <ProgressTrack className="rounded-none">
            <ProgressIndicator className="bg-accent" />
          </ProgressTrack>
        </Progress>
      </div>

      <audio
        ref={audioRef}
        preload="metadata"
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onTimeUpdate={event => {
          const audio = event.currentTarget;
          setProgress(audio.duration ? (audio.currentTime / audio.duration) * 100 : 0);
        }}
        onEnded={() => {
          setIsPlaying(false);
          setProgress(0);
        }}
        onError={() => setPlaybackError('Nie można załadować tego pliku audio.')}
      />
    </div>
  );
}
