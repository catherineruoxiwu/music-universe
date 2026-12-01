import type { Creator, Credit, GenreLevel, GenreTag, LibraryItem } from '../model/types';
import { fromArtistCredit, fromRelations, type RawCredit } from './creditMapper';
import { MIN_ARTIST, SAME_TITLE, TIE, albumTitle, decide, rankRecordings, scoreRecording, yearOf, type ScoredRecording } from './matcher';
import { HttpError, creditedName, type MbArtist, type MbGenre, type MbRecording, type MbRelease, type MusicBrainzApi } from './musicbrainz';
import { leadArtist, lucenePhrase, normalize, normalizeTitle, stripDecorations, titleSimilarity } from './textMatch';

/** What one lookup found out about one song. */
export interface Enrichment {
  item: LibraryItem;
  creators: Creator[];
  credits: Credit[];
  /** Genres from MusicBrainz. Genres the source library gave are kept alongside these. */
  genres: GenreTag[];
  /** False when the lookup failed, so whatever credits were stored before must stay. */
  replaceCredits: boolean;
}

// Long tails of single-vote community tags are noise for a per-item genre.
const MAX_GENRES_PER_LEVEL = 5;

// Each twin costs a request, and requests are rationed to one a second.
const MAX_TWINS = 2;

// Artists of one name that a search is spread over. There are twenty-five called Mayday; the
// one a library means is then found by a song of theirs instead (see `searchRecordings`).
const MAX_NAMESAKES = 5;

/** How far a recording's length may be from the song's and still be found by its length, in milliseconds. */
const LENGTH_WINDOW_MS = 3_000;

/** Found by its length alone, a recording is a candidate only if its title resembles the song's this much, or it sits in the song's place. */
const SOME_TITLE = 0.5;

/** The MusicBrainz artists who go by one name. */
export interface Namesakes {
  /** At most `MAX_NAMESAKES` of them, the likeliest first. */
  ids: string[];
  /** There are more of that name than `ids` holds, so the one the library means may not be among them. */
  crowded: boolean;
}

/**
 * What the lookups have learnt about the artists of a library: for a name as the library writes
 * it, the MusicBrainz artists who go by it. Only names that a search by name found nothing under
 * are in here. One of these is kept for a whole library, so an artist is asked about once and not
 * once per song.
 */
export type KnownArtists = Map<string, Namesakes>;

/** Whether a song still has a lookup to make: never tried, or matched but without its credits read. */
export const needsLookup = (item: LibraryItem): boolean =>
  item.matchStatus === 'PENDING' || (item.matchStatus === 'MATCHED' && item.creditsStatus === 'NOT_QUERIED');

/**
 * Resolves one song against MusicBrainz and reads its credits and genres.
 *
 * An answer MusicBrainz gives is never an exception: the result says whether the song was
 * matched, is doubtful, is unknown or failed. Only being unable to reach MusicBrainz at all is
 * thrown, because that says nothing about the song.
 */
export async function enrichSong(api: MusicBrainzApi, item: LibraryItem, artists: KnownArtists = new Map()): Promise<Enrichment> {
  try {
    let matched = item;
    let twins: MbRecording[] = [];
    if (item.matchStatus !== 'MATCHED' || !item.recordingMbid) {
      const match = await matchSong(api, item, artists);
      matched = match.item;
      twins = match.twins;
      if (matched.matchStatus !== 'MATCHED') return { item: matched, creators: [], credits: [], genres: [], replaceCredits: true };
    }

    let recording = await api.recording(matched.recordingMbid!);
    let raw = recordingCredits(recording);
    // MusicBrainz frequently has the same song twice, with the credits entered on only one copy.
    // When the copy we chose is bare, look at the copies that matched exactly as well (never at a
    // weaker match) and take the first that is documented.
    if (!raw.some((credit) => credit.role !== 'ARTIST')) {
      for (const twin of twins) {
        const other = await api.recording(twin.id);
        const otherRaw = recordingCredits(other);
        if (!otherRaw.some((credit) => credit.role !== 'ARTIST')) continue;
        recording = other;
        raw = otherRaw;
        matched = { ...matched, recordingMbid: other.id, matchedTitle: other.title ?? '', matchedArtist: creditedName(other['artist-credit']) };
        break;
      }
    }

    const release = pickRelease(item, recording.releases ?? []);
    const group = release?.['release-group'];
    const genres = [
      ...genreTags(item.id, 'RECORDING', recording.genres ?? []),
      ...genreTags(item.id, 'RELEASE_GROUP', group?.genres ?? []),
      ...genreTags(item.id, 'ARTIST', (recording['artist-credit'] ?? []).flatMap((c) => c.artist.genres ?? [])),
    ];
    const year = item.year ?? yearOf(group?.['first-release-date']) ?? yearOf(recording['first-release-date']);
    return write({ ...matched, year }, raw, genres);
  } catch (error) {
    // The service answered with an error, or with something that is not what it documents.
    if (error instanceof HttpError) return failed(item, error.message);
    if (error instanceof SyntaxError || error instanceof TypeError) return failed(item, 'Unexpected response from MusicBrainz');
    throw error;
  }
}

const recordingCredits = (recording: MbRecording): RawCredit[] => [
  ...fromArtistCredit(recording['artist-credit'], 'RECORDING'),
  ...fromRelations(recording.relations, 'RECORDING'),
];

/**
 * `twins` are other candidates that matched as well as the chosen one and would have been
 * accepted in its place, best first. Empty unless the match was accepted.
 */
async function matchSong(api: MusicBrainzApi, item: LibraryItem, artists: KnownArtists): Promise<{ item: LibraryItem; twins: MbRecording[] }> {
  const ranked = rankRecordings(item, await searchRecordings(api, item, artists));
  const cleared: LibraryItem = { ...item, creditsStatus: 'NOT_QUERIED', lastError: undefined };
  if (ranked.length === 0) {
    return {
      item: { ...cleared, matchStatus: 'UNMATCHED', matchConfidence: undefined, matchMethod: undefined, recordingMbid: undefined },
      twins: [],
    };
  }
  const best = ranked[0];
  const decided = decide(best);
  const confidence = decided.confidence;
  // Two different songs in the same place, both of the right length, leave nothing to choose by.
  const status = decided.status === 'MATCHED' && best.byPlace && ranked.some((other) => isOtherSongInPlace(best, other)) ? 'LOW_CONFIDENCE' : decided.status;
  const twins =
    status !== 'MATCHED'
      ? []
      : ranked
          .slice(1)
          .filter((other) => other.score >= best.score - TIE && other.titleSimilarity >= best.titleSimilarity - TIE && decide(other).status === 'MATCHED')
          .slice(0, MAX_TWINS)
          .map((other) => other.candidate);
  return {
    item: {
      ...cleared,
      matchStatus: status,
      matchConfidence: confidence,
      matchMethod: best.byPlace ? 'place' : 'search',
      // Kept for doubtful matches too, so exactly this candidate can be confirmed.
      recordingMbid: status === 'UNMATCHED' ? undefined : best.candidate.id,
      matchedTitle: best.candidate.title ?? '',
      matchedArtist: creditedName(best.candidate['artist-credit']),
    },
    twins,
  };
}

/** `other` fits the place as well as `best` does, and is not the same song under the same name. */
const isOtherSongInPlace = (best: ScoredRecording, other: ScoredRecording): boolean =>
  other !== best && other.byPlace && decide(other).status === 'MATCHED' && titleSimilarity(best.candidate.title ?? '', other.candidate.title ?? '') < SAME_TITLE;

async function searchRecordings(api: MusicBrainzApi, item: LibraryItem, artists: KnownArtists): Promise<MbRecording[]> {
  const title = lucenePhrase(stripDecorations(item.title));
  // Title and artist are required; the album is optional and only lifts recordings from it to the
  // top of the results, where the limit cannot cut them off.
  const album = item.album?.trim() ? ' release:' + lucenePhrase(stripDecorations(albumTitle(item.album))) : '';
  const lead = leadArtist(item.artist);

  // An artist already known to be listed under another name is not searched for by this one again.
  if (!artists.get(item.artist)?.ids.length) {
    const found = await api.searchRecordings(`+recording:${title} +artist:${lucenePhrase(item.artist)}${album}`);
    if (found.length > 0) return found;
    // "A & B" style strings rarely match an artist phrase; retry on the lead artist alone.
    if (lead !== null) {
      const byLead = await api.searchRecordings(`+recording:${title} +artist:${lucenePhrase(lead)}${album}`);
      if (byLead.length > 0) return byLead;
    }
    // The search knows artists by the name printed on the record. A library that calls 徐佳瑩
    // "Lala Hsu" finds nothing above. Who goes by that name is asked once for all her songs.
    if (!artists.has(item.artist)) artists.set(item.artist, await artistsNamed(api, lead === null ? [item.artist] : [item.artist, lead]));
  }
  const known = artists.get(item.artist)!;
  if (known.ids.length === 0) return [];

  const byThem = await recordingsBy(api, item, known.ids, title, album);
  if (byThem.length > 0 || !known.crowded) return byThem;

  // A name many artists share, and the ones asked about have no such song. Whoever has a song of
  // this title and goes by this name is the one the library means, and is asked first from now on.
  const byTitle = (await api.searchRecordings(`+recording:${title}${album}`, true)).filter(
    (candidate) => scoreRecording(item, candidate).artistSimilarity >= MIN_ARTIST,
  );
  const names = (lead === null ? [item.artist] : [item.artist, lead]).map(normalize);
  const theirs = byTitle.flatMap((candidate) => (candidate['artist-credit'] ?? []).map((credit) => credit.artist)).filter((artist) => names.some((name) => goesBy(artist, name)));
  if (theirs.length > 0) known.ids = [...new Set([...theirs.map((artist) => artist.id), ...known.ids])].slice(0, MAX_NAMESAKES);
  return byTitle;
}

/** Recordings by any of `ids` that could be the song: called what the library calls it, or as long as it and in its place. */
async function recordingsBy(api: MusicBrainzApi, item: LibraryItem, ids: string[], title: string, album: string): Promise<MbRecording[]> {
  const by = `+arid:(${ids.join(' OR ')})`;
  if (item.durationMs === undefined) return api.searchRecordings(`${by} +recording:${title}${album}`);
  // Either called what the library calls the song or as long as it: a title the store has
  // translated matches nothing, and then the length finds the album's tracks.
  const length = `dur:[${Math.max(0, item.durationMs - LENGTH_WINDOW_MS)} TO ${item.durationMs + LENGTH_WINDOW_MS}]`;
  const found = await api.searchRecordings(`${by} +(recording:${title} OR ${length})${album}`, true);
  // What only the length found is a candidate when it sits where the song does. Anything else of
  // that length is another of the artist's songs, and not worth asking the user about.
  const named = normalizeTitle(item.title);
  return found.filter((candidate) => normalizeTitle(candidate.title ?? '').includes(named) || scoreRecording(item, candidate).titleSimilarity >= SOME_TITLE);
}

/** Whether `name`, normalized, is the artist's name or another name recorded for them. */
const goesBy = (artist: MbArtist, name: string): boolean =>
  [artist.name, ...(artist.aliases ?? []).map((alias) => alias.name)].some((known) => normalize(known ?? '') === name);

/** The MusicBrainz artists who go by the first of `names` that anyone goes by. */
async function artistsNamed(api: MusicBrainzApi, names: string[]): Promise<Namesakes> {
  for (const name of names) {
    const wanted = normalize(name);
    // Exactly that name: the search also returns artists whose names merely contain it.
    const ids = (await api.searchArtists(name)).filter((artist) => goesBy(artist, wanted)).map((artist) => artist.id);
    if (ids.length > 0) return { ids: ids.slice(0, MAX_NAMESAKES), crowded: ids.length > MAX_NAMESAKES };
  }
  return { ids: [], crowded: false };
}

/** The release this song most plausibly came from: the library's album if listed, else the earliest album. */
function pickRelease(item: LibraryItem, releases: MbRelease[]): MbRelease | undefined {
  const album = item.album;
  const rank = (release: MbRelease) => {
    const group = release['release-group'];
    return [
      album && titleSimilarity(album, release.title ?? '') >= 0.85 ? 1 : 0,
      release.status === 'Official' ? 1 : 0,
      group?.['primary-type'] === 'Album' && (group['secondary-types'] ?? []).length === 0 ? 1 : 0,
    ];
  };
  // Earlier is better; undated releases sort last.
  const date = (release: MbRelease) => release.date || '9999';
  return [...releases].sort((a, b) => {
    const [ra, rb] = [rank(a), rank(b)];
    return rb[0] - ra[0] || rb[1] - ra[1] || rb[2] - ra[2] || (date(a) < date(b) ? -1 : date(a) > date(b) ? 1 : 0);
  })[0];
}

function write(item: LibraryItem, raw: RawCredit[], genres: GenreTag[]): Enrichment {
  const creators = new Map<string, Creator>();
  const credits = new Map<string, Credit>();
  for (const credit of raw) {
    const artist = credit.artist;
    if (!creators.has(artist.id)) {
      creators.set(artist.id, {
        id: artist.id,
        name: artist.name ?? '',
        ...(artist.type ? { type: artist.type } : {}),
        ...(artist.disambiguation?.trim() ? { note: artist.disambiguation } : {}),
      });
    }
    const key = [artist.id, credit.role, credit.detail, credit.scope].join('\n');
    if (!credits.has(key)) {
      credits.set(key, { itemId: item.id, creatorId: artist.id, role: credit.role, detail: credit.detail, scope: credit.scope, trackCount: 0 });
    }
  }
  // "Has role data" means more than the performer credit every recording carries.
  const hasCredits = [...credits.values()].some((credit) => credit.role !== 'ARTIST');
  return {
    item: { ...item, creditsStatus: hasCredits ? 'FETCHED' : 'EMPTY', lastError: undefined },
    creators: [...creators.values()],
    credits: [...credits.values()],
    genres,
    replaceCredits: true,
  };
}

function genreTags(itemId: string, level: GenreLevel, genres: MbGenre[]): GenreTag[] {
  const votes = new Map<string, number>();
  for (const genre of genres) {
    const name = (genre.name ?? '').trim().toLowerCase();
    if (name !== '') votes.set(name, (votes.get(name) ?? 0) + (genre.count ?? 1));
  }
  return [...votes.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_GENRES_PER_LEVEL)
    .map(([genre, count]) => ({ itemId, genre, level, votes: count }));
}

function failed(item: LibraryItem, message: string): Enrichment {
  const alreadyMatched = item.matchStatus === 'MATCHED';
  return {
    item: {
      ...item,
      matchStatus: alreadyMatched ? 'MATCHED' : 'FAILED',
      creditsStatus: alreadyMatched ? 'FAILED' : item.creditsStatus,
      lastError: message,
    },
    creators: [],
    credits: [],
    genres: [],
    replaceCredits: false,
  };
}
