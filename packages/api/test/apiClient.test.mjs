import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, createApiClient, paginate } from '../dist/index.js';

const jsonResponse = (body, status = 200, headers = {}) =>
     new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/jsonResponse', ...headers },
     });
const tokens = tokenIndex => ({
     sessionId: `session-${tokenIndex}`,
     sessionToken: `access-${tokenIndex}`,
     refreshToken: 'refresh-token',
     idleExpiresAt: '2030-01-01T00:00:00Z',
     absoluteExpiresAt: '2030-02-01T00:00:00Z',
});
const logger = { info() { }, error() { } };

test('uses base URL, deduplicates in-flight GETs, caches, and invalidates', async () => {
     let calls = 0;
     const client = createApiClient({
          baseUrl: '/api',
          cacheTtlMs: 1_000,
          logger,
          fetch: async url => {
               calls++;
               assert.equal(url, '/api/');
               return jsonResponse({ ok: 'ok', path: '/' });
          },
     });
     await Promise.all([client.request('system.health.get'), client.request('system.health.get')]);
     await client.request('system.health.get');
     assert.equal(calls, 1);
     assert.equal(client.cache.invalidate('system.health.get'), 1);
     await client.request('system.health.get');
     assert.equal(calls, 2);
});

test('refreshes every protected call and coalesces concurrent refreshes', async () => {
     let refreshes = 0;
     const authHeaders = [];
     const saved = { refreshToken: 'refresh-token' };
     const client = createApiClient({
          baseUrl: 'https://music.test',
          logger,
          tokens: {
               getRefreshToken: () => saved.refreshToken,
               setTokens: value => Object.assign(saved, value),
          },
          fetch: async (url, init) => {
               if (url.endsWith('/auth/refresh')) {
                    refreshes++;
                    await new Promise(resolve => setTimeout(resolve, 2));
                    return jsonResponse(tokens(refreshes));
               }
               authHeaders.push(new Headers(init.headers).get('authorization'));
               return url.endsWith('/auth/me')
                    ? jsonResponse({ public_id: 'a'.repeat(32), identities: [] })
                    : jsonResponse({ mfa: { value: false, policy: 'inherited' } });
          },
     });
     const [user, config] = await Promise.all([client.request('auth.session.me'), client.request('auth.config.get')]);
     assert.equal(user.publicId, 'a'.repeat(32));
     assert.equal(config.mfa.policy, 'inherited');
     assert.equal(refreshes, 1);
     assert.deepEqual(authHeaders, ['Bearer access-1', 'Bearer access-1']);
     await client.request('auth.session.me');
     assert.equal(refreshes, 2);
});

test('validates login wire data, converts dates, and saves returned tokens', async () => {
     let saved;
     const client = createApiClient({
          baseUrl: 'https://music.test',
          logger,
          tokens: {
               getRefreshToken: () => saved?.refreshToken,
               setTokens: value => {
                    saved = value;
               },
          },
          fetch: async () => jsonResponse(tokens(1)),
     });
     const result = await client.request('auth.login.continue', {
          params: { id: 'attempt' },
          body: { method: 'password', value: 'secret' },
     });
     assert.ok(result.idleExpiresAt instanceof Date);
     assert.equal(saved.refreshToken, 'refresh-token');
});

test('maps audit filters and converts audit timestamps', async () => {
     let auditUrl;
     const client = createApiClient({
          baseUrl: 'https://music.test',
          logger,
          tokens: { getRefreshToken: () => 'refresh-token', setTokens() { } },
          fetch: async url => {
               if (url.endsWith('/auth/refresh')) return jsonResponse(tokens(1));
               auditUrl = url;
               return jsonResponse({
                    entries: [
                         {
                              id: 1,
                              action: 'auth.login.success',
                              actorType: 'user',
                              actorUserPublicId: null,
                              targetType: null,
                              targetId: null,
                              success: true,
                              oldValue: null,
                              newValue: null,
                              ip: null,
                              userAgent: null,
                              createdAt: '2025-01-02T03:04:05Z',
                         },
                    ],
                    nextCursor: null,
               });
          },
     });
     const page = await client.request('security.audit.list', {
          query: { actorPublicId: 'b'.repeat(32) },
     });
     assert.equal(new URL(auditUrl).searchParams.get('actor'), 'b'.repeat(32));
     assert.ok(page.entries[0].createdAt instanceof Date);
});

test('retries eligible GETs and reports typed HTTP failures', async () => {
     let calls = 0;
     const attempts = [];
     const retryClient = createApiClient({
          baseUrl: 'https://music.test',
          logger,
          retryAttempts: 1,
          hooks: { onRequest: context => attempts.push(context.attempt) },
          fetch: async () => (++calls === 1 ? jsonResponse({ error: 'retry' }, 503) : jsonResponse({ ok: 'ok', path: '/' })),
     });
     await retryClient.request('system.health.get');
     assert.equal(calls, 2);
     assert.deepEqual(attempts, [1, 2]);

     const errorClient = createApiClient({
          baseUrl: 'https://music.test',
          logger,
          fetch: async () => jsonResponse({ error: 'denied' }, 403, { 'x-test': 'present' }),
     });
     await assert.rejects(errorClient.request('system.health.get'), error => {
          assert.ok(error instanceof ApiError);
          assert.equal(error.status, 403);
          assert.equal(error.headers.get('x-test'), 'present');
          assert.deepEqual(error.body, { error: 'denied' });
          return true;
     });
});

test('supports abortable timeouts and cursor pagination', async () => {
     const timeoutClient = createApiClient({
          baseUrl: 'https://music.test',
          logger,
          timeoutMs: 2,
          retryAttempts: 0,
          fetch: async (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })),
     });
     await assert.rejects(timeoutClient.request('system.health.get'), error => error.code === 'aborted');

     const pages = [
          { items: [1, 2], next: 2 },
          { items: [3], next: null },
     ];
     const items = [];
     for await (const item of paginate(
          async () => pages.shift(),
          page => page.items,
          page => page.next,
     ))
          items.push(item);
     assert.deepEqual(items, [1, 2, 3]);
});

test('validates typed queue mutations, sends idempotency headers, and parses queue dates', async () => {
     const queuePublicId = 'a'.repeat(32);
     const songPublicId = 'b'.repeat(32);
     const saved = { refreshToken: 'refresh-token' };
     let mutationHeaders;
     const client = createApiClient({
          baseUrl: 'https://music.test',
          logger,
          tokens: {
               getRefreshToken: () => saved.refreshToken,
               setTokens: value => Object.assign(saved, value),
          },
          fetch: async (url, init) => {
               if (url.endsWith('/auth/refresh')) return jsonResponse(tokens(1));
               mutationHeaders = new Headers(init.headers);
               return jsonResponse({
                    id: queuePublicId,
                    status: 'queued',
                    addedAt: '2026-11-12T10:00:00Z',
                    queuePosition: 1,
                    dynamicScheduleEntryId: null,
                    allocatedPosition: null,
                    song: {
                         publicId: songPublicId,
                         title: 'Queue Song',
                         artists: [{ publicId: 'c'.repeat(32), displayName: 'Artist' }],
                         album: null,
                         durationMs: 180_000,
                         audioFiles: [],
                    },
               }, 201);
          },
     });

     const item = await client.request('queue.enqueue', {
          body: { songPublicId },
          idempotencyKey: 'queue-enqueue-test-1',
     });
     assert.equal(mutationHeaders.get('idempotency-key'), 'queue-enqueue-test-1');
     assert.equal(item.id, queuePublicId);
     assert.ok(item.addedAt instanceof Date);
     assert.equal(item.song.title, 'Queue Song');
     await assert.rejects(
          // @ts-expect-error queue mutations require an idempotency key
          client.request('queue.remove', { params: { queueId: queuePublicId } }),
          TypeError,
     );
});

test('maps song and queue cursor filters and validates playable audio metadata', async () => {
     const saved = { refreshToken: 'refresh-token' };
     const requestedUrls = [];
     const client = createApiClient({
          baseUrl: 'https://music.test',
          logger,
          tokens: {
               getRefreshToken: () => saved.refreshToken,
               setTokens: value => Object.assign(saved, value),
          },
          fetch: async url => {
               if (url.endsWith('/auth/refresh')) return jsonResponse(tokens(1));
               requestedUrls.push(url);
               if (url.includes('/songs?')) {
                    return jsonResponse({
                         items: [
                              {
                                   publicId: 'd'.repeat(32),
                                   title: 'Search Song',
                                   artists: [],
                                   album: { publicId: 'e'.repeat(32), title: 'Album' },
                                   durationMs: 120_000,
                                   audioFiles: [
                                        {
                                             format: 'mp3',
                                             bitrateKbps: 320,
                                             sampleRateHz: 44_100,
                                             channels: 2,
                                             durationMs: 120_000,
                                             fileSizeBytes: 4_800_000,
                                             isPrimary: true,
                                             url: 'https://audio.test/song.mp3',
                                        },
                                   ],
                              },
                         ],
                         nextCursor: 'opaque-song-cursor',
                    });
               }
               return jsonResponse({ items: [], nextCursor: null });
          },
     });

     const songs = await client.request('songs.search', {
          query: { q: 'search', cursor: 'opaque-song-cursor', limit: 20 },
     });
     await client.request('queue.list', {
          query: { status: ['queued', 'playing'], cursor: 'opaque-queue-cursor' },
     });
     const songUrl = new URL(requestedUrls[0]);
     assert.equal(songUrl.searchParams.get('q'), 'search');
     assert.equal(songUrl.searchParams.get('cursor'), 'opaque-song-cursor');
     assert.equal(songUrl.searchParams.get('limit'), '20');
     const queueUrl = new URL(requestedUrls[1]);
     assert.deepEqual(queueUrl.searchParams.getAll('status'), ['queued', 'playing']);
     assert.equal(songs.items[0].audioFiles[0].url, 'https://audio.test/song.mp3');
     assert.equal(songs.items[0].audioFiles[0].fileSizeBytes, 4_800_000);
});

test('maps voting routes, validates ordered ballots, and parses poll/settings responses', async () => {
     const songPublicId = 'c'.repeat(32);
     const calls = [];
     const client = createApiClient({
          baseUrl: 'https://music.test',
          logger,
          tokens: { getRefreshToken: () => 'refresh-token', setTokens() { } },
          fetch: async (url, init) => {
               if (url.endsWith('/auth/refresh')) return jsonResponse(tokens(1));
               calls.push({ url, method: init.method, body: init.body });
               if (url.endsWith('/voting/polls/2026-12-01/ballot')) {
                    return jsonResponse({ songPublicIds: [songPublicId], submittedAt: '2026-11-30T10:00:00Z' });
               }
               if (url.endsWith('/voting/polls/2026-12-01')) {
                    return jsonResponse({
                         poll: {
                              targetDate: '2026-12-01',
                              state: 'open',
                              maxRankedSongs: 5,
                              ballotCutoffAt: '2026-12-01T00:00:00Z',
                              generationError: null,
                         },
                    });
               }
               return jsonResponse({ maxRankedSongs: 5, showLiveResults: true });
          },
     });

     const ballot = await client.request('voting.ballot.replace', {
          params: { date: '2026-12-01' },
          body: { songPublicIds: [songPublicId] },
     });
     assert.deepEqual(ballot.songPublicIds, [songPublicId]);
     assert.ok(ballot.submittedAt instanceof Date);
     assert.equal(calls[0].method, 'PUT');
     assert.deepEqual(JSON.parse(calls[0].body), { songPublicIds: [songPublicId] });

     const poll = await client.request('voting.poll.get', { params: { date: '2026-12-01' } });
     assert.equal(poll.poll.state, 'open');
     assert.ok(poll.poll.ballotCutoffAt instanceof Date);

     const settings = await client.request('voting.settings.update', {
          body: { maxRankedSongs: 5, showLiveResults: true },
     });
     assert.deepEqual(settings, { maxRankedSongs: 5, showLiveResults: true });

     await assert.rejects(
          client.request('voting.ballot.replace', {
               params: { date: '2026-12-01' },
               body: { songPublicIds: [songPublicId, songPublicId] },
          }),
          /Response did not match|unique/,
     );
});

test('requires a non-empty song search term', async () => {
     const client = createApiClient({ baseUrl: 'https://music.test', logger });
     await assert.rejects(client.request('songs.search'), TypeError);
     await assert.rejects(client.request('songs.search', { query: { q: '   ' } }), TypeError);
});
