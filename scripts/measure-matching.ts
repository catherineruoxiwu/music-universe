// Measures how songs are matched, against the real MusicBrainz.
//
//   npx rolldown scripts/measure-matching.ts --file /tmp/measure-matching.mjs --platform node
//   node /tmp/measure-matching.mjs songs.json results.json [cache-directory]
//
// songs.json is a list of { title, artist, album?, durationMs?, year?, trackNumber?, trackCount?,
// discNumber? }, written the way a music library lists them. Keep such a list out of the
// repository when it is somebody's own library. Every song goes through the same lookup the site makes, at the same pace: one
// request at a time, at least 1.1 s apart. Answers are kept in the cache directory, so measuring
// again after a change to the matching only asks MusicBrainz what it was not asked before.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { enrichSong, type KnownArtists } from '../src/enrich/enricher';
import { createMusicBrainzApi, PoliteFetcher, type MusicBrainzApi } from '../src/enrich/musicbrainz';
import type { LibraryItem } from '../src/model/types';

interface Song {
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  year?: number;
  trackNumber?: number;
  trackCount?: number;
  discNumber?: number;
}

const [songsFile, resultsFile, cacheDirectory = '.musicbrainz-cache'] = process.argv.slice(2);
if (!songsFile || !resultsFile) {
  console.error('usage: measure-matching <songs.json> <results.json> [cache-directory]');
  process.exit(2);
}
mkdirSync(cacheDirectory, { recursive: true });

let busy = 0;
let waitedMs = 0;
const fetcher = new PoliteFetcher({
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // MusicBrainz asks every client to say who it is. A page cannot; a script can and must.
  fetch: async (input, init) => {
    const started = performance.now();
    const response = await fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), 'User-Agent': 'MusicUniverse/0.1.0 ( https://github.com/catherineruoxiwu/music-universe )' } });
    waitedMs += performance.now() - started;
    if (response.status === 503) busy++;
    return response;
  },
});
const live = createMusicBrainzApi(fetcher) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;

let asked = 0;
let calls: { call: string; cached: boolean; results?: number }[] = [];

/** The real API, remembering every answer on disk. */
const api = new Proxy(live, {
  get(target, method: string) {
    return async (...args: unknown[]) => {
      const call = `${method}(${args.map((arg) => JSON.stringify(arg)).join(', ')})`;
      const file = join(cacheDirectory, createHash('sha1').update(call).digest('hex').slice(0, 20) + '.json');
      const cached = existsSync(file);
      let answer: unknown;
      if (cached) {
        answer = JSON.parse(readFileSync(file, 'utf8')).answer;
      } else {
        answer = await target[method](...args);
        asked++;
        writeFileSync(file, JSON.stringify({ call, answer }));
      }
      calls.push({ call, cached, ...(Array.isArray(answer) ? { results: answer.length } : {}) });
      return answer;
    };
  },
}) as unknown as MusicBrainzApi;

const songs = JSON.parse(readFileSync(songsFile, 'utf8')) as Song[];
const results: unknown[] = [];
const tally = new Map<string, number>();
// As on the site: what is learnt about an artist's names serves every later song of theirs.
const artists: KnownArtists = new Map();
let requests = 0;
const began = performance.now();

for (const [index, song] of songs.entries()) {
  const item: LibraryItem = {
    id: `song-${index}`,
    kind: 'SONG',
    title: song.title,
    artist: song.artist,
    ...(song.album ? { album: song.album } : {}),
    ...(song.durationMs ? { durationMs: song.durationMs } : {}),
    ...(song.year ? { year: song.year } : {}),
    ...(song.trackNumber ? { trackNumber: song.trackNumber } : {}),
    ...(song.trackCount ? { trackCount: song.trackCount } : {}),
    ...(song.discNumber ? { discNumber: song.discNumber } : {}),
    matchStatus: 'PENDING',
    creditsStatus: 'NOT_QUERIED',
    included: true,
  };
  calls = [];
  let outcome: string;
  let found: LibraryItem | null = null;
  let people = 0;
  try {
    const enrichment = await enrichSong(api, item, artists);
    found = enrichment.item;
    people = new Set(enrichment.credits.filter((credit) => credit.role !== 'ARTIST').map((credit) => credit.creatorId)).size;
    outcome =
      found.matchStatus === 'MATCHED'
        ? found.creditsStatus === 'FETCHED'
          ? 'matched, with credits'
          : found.creditsStatus === 'EMPTY'
            ? 'matched, no credits listed'
            : 'matched, credits failed'
        : found.matchStatus === 'LOW_CONFIDENCE'
          ? 'needs review'
          : found.matchStatus === 'UNMATCHED'
            ? 'not matched'
            : 'lookup failed';
  } catch (error) {
    outcome = 'lookup failed';
    console.error(String(error));
  }
  tally.set(outcome, (tally.get(outcome) ?? 0) + 1);
  requests += calls.length;
  results.push({
    ...song,
    outcome,
    matchedTitle: found?.matchedTitle,
    matchedArtist: found?.matchedArtist,
    method: found?.matchMethod,
    confidence: found?.matchConfidence === undefined ? undefined : Math.round(found.matchConfidence * 100) / 100,
    recording: found?.recordingMbid,
    people,
    requests: calls.length,
    calls,
  });
  console.error(
    `${String(index + 1).padStart(3)}/${songs.length} ${outcome.padEnd(26)} ${song.title} · ${song.artist}` +
      (found?.matchedTitle ? `  →  ${found.matchedTitle} · ${found.matchedArtist}${found.matchMethod === 'place' ? '  (by place)' : ''}` : '') +
      `  [${calls.length} req]`,
  );
  writeFileSync(resultsFile, JSON.stringify(results, null, 1));
}

console.log(`\n${songs.length} songs, ${requests} requests (${(requests / songs.length).toFixed(2)} a song), ${asked} of them sent to MusicBrainz now`);
if (asked > 0) {
  const seconds = (performance.now() - began) / 1000;
  console.log(
    `  sent now: ${asked} answered and ${busy} turned away as busy (503), in ${Math.round(seconds)} s: ${(seconds / asked).toFixed(2)} s a request, ${(waitedMs / 1000 / (asked + busy)).toFixed(2)} s of it waiting for the answer`,
  );
}
for (const [outcome, count] of [...tally.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(count).padStart(4)}  ${String(Math.round((count * 100) / songs.length)).padStart(3)}%  ${outcome}`);
}
