import type { LibraryItem, MatchStatus } from '../model/types';
import { creditedName, type MbRecording } from './musicbrainz';
import { artistSimilarity, durationSimilarity, titleSimilarity } from './textMatch';

export interface ScoredRecording {
  candidate: MbRecording;
  score: number;
  /** How well the candidate's title fits or, failing that, its place on the album, which can stand in for a title. */
  titleSimilarity: number;
  artistSimilarity: number;
  /** The candidate appears on the album the song was saved from. */
  onAlbum: boolean;
  /** No title of the candidate is the library's; it is taken for the song because of where it sits on its album. */
  byPlace: boolean;
}

// Decides whether a MusicBrainz candidate is trustworthy enough to take credits from.
//
// The rule the product depends on: a doubtful match is kept as LOW_CONFIDENCE with no credits,
// never drawn as fact on a best guess.

/** Text-search matches at or above this score are accepted. */
export const ACCEPT = 0.82;

/** Below ACCEPT but at or above this, the candidate is kept for the user to confirm. */
export const DOUBT = 0.55;

/** However well the rest fits, a candidate whose artist resembles the library's less than this is not accepted. */
export const MIN_ARTIST = 0.7;

/** Candidates scoring within this of the best are the same song as far as the text can tell. */
export const TIE = 0.01;

/** A title has to resemble the library's at least this much for the candidate to be accepted. */
export const SAME_TITLE = 0.85;

/**
 * What being in the same place on the album counts for, where a title would count 1 at most.
 *
 * A store outside Asia lists a Chinese album in translation: 徐佳瑩's 尋人啟事 is "Missing" by
 * "Lala Hsu", and its songs have English names MusicBrainz has never heard of. Such a song has no
 * title to go by. But the same artist's recording that is the same track of the same disc, on an
 * album of the same year with as many tracks, and as long to within seconds, is that song.
 */
const SAME_PLACE = 0.9;

/**
 * The same, on an album with another number of tracks: probably another edition of the album, but
 * editions differ in more than their length. Not enough to accept; enough to ask the user about.
 */
const NEAR_PLACE = 0.6;

export const yearOf = (date: string | null | undefined): number | undefined => {
  const year = Number((date ?? '').slice(0, 4));
  return Number.isInteger(year) && year > 0 ? year : undefined;
};

const RENDITION = /\b(live|remix|dj[-‐ ]?mix|megamix|demo|acoustic|instrumental|karaoke|session|rehearsal|cover|medley|a cappella|acapella)\b/g;

function isOtherRendition(itemTitle: string, disambiguation: string | null | undefined): boolean {
  const title = itemTitle.toLowerCase();
  return [...(disambiguation ?? '').toLowerCase().matchAll(RENDITION)].some((match) => !title.includes(match[0]));
}

const ALBUM_SUFFIX = /\s+-\s+(EP|Single)\s*$/i;

/** Apple Music names singles and EPs "Title - Single" / "Title - EP"; MusicBrainz does not. */
export const albumTitle = (raw: string): string => raw.replace(ALBUM_SUFFIX, '');

/**
 * The names a recording goes by: its own, and those of the tracks it is on its releases. A release
 * made for another market prints the titles in that market's language, so 晴天 is also "Sunny Day".
 */
function titlesOf(recording: MbRecording): string[] {
  const titles = new Set([recording.title ?? '']);
  for (const release of recording.releases ?? []) {
    for (const medium of release.media ?? []) {
      for (const track of medium.track ?? []) if (track.title) titles.add(track.title);
    }
  }
  return [...titles];
}

/**
 * Whether, on one of its releases, the recording is the track the library says: the same number
 * on the same disc of a release from the same year. `SAME_PLACE` when that disc has as many
 * tracks as the library's album too, `NEAR_PLACE` when it has not, 0 when it is somewhere else.
 *
 * The year is what tells an artist's albums apart: every one of them has a track 4, and among ten
 * albums one of those is as long as this song more often than not.
 */
function placeOf(item: LibraryItem, recording: MbRecording): number {
  if (item.trackNumber === undefined || item.year === undefined) return 0;
  let place = 0;
  for (const release of recording.releases ?? []) {
    if ((yearOf(release.date) ?? yearOf(recording['first-release-date'])) !== item.year) continue;
    for (const medium of release.media ?? []) {
      if (item.discNumber !== undefined && medium.position != null && medium.position !== item.discNumber) continue;
      const isTrack = (medium.track ?? []).some(
        (track, i) => (medium['track-offset'] != null ? medium['track-offset'] + i + 1 : Number(track.number)) === item.trackNumber,
      );
      if (!isTrack) continue;
      if (medium['track-count'] === item.trackCount) return SAME_PLACE;
      place = NEAR_PLACE;
    }
  }
  return place;
}

export function scoreRecording(item: LibraryItem, recording: MbRecording): ScoredRecording {
  const credit = recording['artist-credit'] ?? [];
  const names = credit.map((c) => c.name ?? c.artist.name ?? '');
  const aliases = credit.flatMap((c) => [c.artist.name ?? '', ...(c.artist.aliases ?? []).map((alias) => alias.name ?? '')]);
  const artist = artistSimilarity(item.artist, names, creditedName(credit), aliases);
  const duration = durationSimilarity(item.durationMs, recording.length);
  const byTitle = Math.max(...titlesOf(recording).map((candidate) => titleSimilarity(item.title, candidate)));
  // Only with the length agreeing too: the same slot of another edition can hold another song.
  const place = byTitle < SAME_TITLE && duration === 1 ? placeOf(item, recording) : 0;
  const title = Math.max(byTitle, place);
  const byPlace = place === SAME_PLACE && place > byTitle;
  let score = 0.45 * title + 0.35 * artist + 0.2 * duration;
  const album = item.album ? albumTitle(item.album) : null;
  const onAlbum = album !== null && (recording.releases ?? []).some((release) => titleSimilarity(album, release.title ?? '') >= 0.9);
  if (onAlbum) score += 0.05;
  // Music videos are separate MusicBrainz recordings and rarely carry studio credits.
  if (recording.video === true) score -= 0.2;
  // A live take or a DJ mix of the song is a different recording with its own credits. Unless the
  // library's title says that is what was saved, it must not pass as the song.
  if (isOtherRendition(item.title, recording.disambiguation)) score -= 0.2;
  return { candidate: recording, score: Math.min(Math.max(score, 0), 1), titleSimilarity: title, artistSimilarity: artist, onAlbum, byPlace };
}

/**
 * Orders candidates best first, and does it the same way every time.
 *
 * MusicBrainz often holds several recordings of one song that score identically (the album cut, a
 * single, a streaming re-upload) and returns them in no fixed order. Among those, one found on
 * the library's own album goes first, then the one on the most releases: that is the entry
 * editors treat as canonical and attach credits to. The id settles what is still level, so a
 * re-import cannot flip a match.
 */
export function rankRecordings(item: LibraryItem, candidates: MbRecording[]): ScoredRecording[] {
  const scored = candidates.map((candidate) => scoreRecording(item, candidate));
  if (scored.length === 0) return [];
  const best = Math.max(...scored.map((s) => s.score));
  // Level on score is not yet the same song: "Apples1:3" scores within a hair of "Apples1:9" when
  // both are ten seconds long. Of those level on score, the ones whose title fits best are tied.
  const bestTitle = Math.max(...scored.filter((s) => s.score >= best - TIE).map((s) => s.titleSimilarity));
  const tied = (s: ScoredRecording) => s.score >= best - TIE && s.titleSimilarity >= bestTitle - TIE;
  const spread = (s: ScoredRecording) => (tied(s) ? (s.candidate.releases ?? []).length : s.score);
  return scored.sort(
    (a, b) =>
      Number(tied(b)) - Number(tied(a)) ||
      Number(b.onAlbum) - Number(a.onAlbum) ||
      spread(b) - spread(a) ||
      b.score - a.score ||
      (a.candidate.id < b.candidate.id ? -1 : a.candidate.id > b.candidate.id ? 1 : 0),
  );
}

export function decide(scored: ScoredRecording): { status: MatchStatus; confidence: number } {
  if (scored.score >= ACCEPT && scored.titleSimilarity >= SAME_TITLE && scored.artistSimilarity >= MIN_ARTIST) {
    return { status: 'MATCHED', confidence: scored.score };
  }
  return { status: scored.score >= DOUBT ? 'LOW_CONFIDENCE' : 'UNMATCHED', confidence: scored.score };
}
