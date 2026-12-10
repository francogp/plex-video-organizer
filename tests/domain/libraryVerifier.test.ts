import { describe, expect, it } from 'vite-plus/test';

import {
  buildMovieVerificationEntry,
  buildTvVerificationEntry,
  parseLibraryRootName
} from '../../src/domain/libraryVerifier.ts';
import { formatMovieRelativePath, formatTvRelativePath } from '../../src/domain/plexFormatter.ts';
import { asImdbId, asTvdbId } from '../../src/domain/types.ts';

describe('libraryVerifier domain', () => {
  it('parses root folder names with Plex tags, year, edition, and brackets', () => {
    const parsed = parseLibraryRootName(
      'Blade Runner (1982) {imdb-tt0083658} {edition-Final Cut} [1080p, x265]'
    );
    expect(parsed.cleanTitle).toBe('Blade Runner');
    expect(parsed.year).toBe(1982);
    expect(parsed.imdbId).toBe(asImdbId('tt0083658'));
    expect(parsed.edition).toBe('Final Cut');
    expect(parsed.bracketTags).toEqual(['1080p', 'x265']);
  });

  it('returns null for a strictly compliant TV show', () => {
    const episodeTitles = new Map([['1:1', 'The End']]);
    const entry = buildTvVerificationEntry({
      category: 'tv-shows',
      currentRootName: 'Fallout (2024) {tvdb-416744}',
      resolvedTitle: 'Fallout',
      resolvedYear: 2024,
      tvdbId: asTvdbId('416744'),
      episodeTitles,
      seasonDirs: [
        {
          dirName: 'Season 01',
          files: [
            'Fallout (2024) - s01e01 - The End.mkv',
            'Fallout (2024) - s01e01 - The End.en.srt'
          ]
        }
      ]
    });
    expect(entry).toBeNull();
  });

  it('builds bottom-up rename steps for a non-compliant TV show (file -> season-dir -> root-dir)', () => {
    const episodeTitles = new Map([['1:1', 'The End']]);
    const entry = buildTvVerificationEntry({
      category: 'tv-shows',
      currentRootName: 'Fallout {tvdb-416744}',
      resolvedTitle: 'Fallout',
      resolvedYear: 2024,
      tvdbId: asTvdbId('416744'),
      episodeTitles,
      seasonDirs: [
        {
          dirName: 'season 1',
          files: ['Fallout.S01E01.mkv', 'Fallout.S01E01.es.srt']
        }
      ]
    });
    expect(entry).not.toBeNull();
    expect(entry?.issues).toContain('MISSING_YEAR');
    expect(entry?.issues).toContain('NON_STANDARD_SEASON_DIR');
    expect(entry?.issues).toContain('NON_STANDARD_FILENAME');
    expect(entry?.issues).not.toContain('SUBTITLE_STEM_MISMATCH');

    const kinds = entry?.steps.map((s) => s.kind);
    expect(kinds).toEqual(['file', 'file', 'season-dir', 'root-dir']);
    expect(entry?.steps[0]).toEqual({
      kind: 'file',
      fromRelative: 'Fallout {tvdb-416744}/season 1/Fallout.S01E01.mkv',
      toRelative: 'Fallout {tvdb-416744}/season 1/Fallout (2024) - s01e01 - The End.mkv'
    });
    expect(entry?.steps[2]).toEqual({
      kind: 'season-dir',
      fromRelative: 'Fallout {tvdb-416744}/season 1',
      toRelative: 'Fallout {tvdb-416744}/Season 01'
    });
    expect(entry?.steps[3]).toEqual({
      kind: 'root-dir',
      fromRelative: 'Fallout {tvdb-416744}',
      toRelative: 'Fallout (2024) {tvdb-416744}'
    });
  });

  it('builds bottom-up rename steps for a non-compliant movie (file -> root-dir)', () => {
    const entry = buildMovieVerificationEntry({
      category: 'movies',
      currentRootName: 'Dune {imdb-tt1160419}',
      resolvedTitle: 'Dune',
      resolvedYear: 2021,
      imdbId: asImdbId('tt1160419'),
      files: ['dune.mkv', 'dune.en.srt']
    });
    expect(entry).not.toBeNull();
    expect(entry?.issues).toContain('MISSING_YEAR');
    expect(entry?.issues).toContain('NON_STANDARD_FILENAME');
    expect(entry?.issues).not.toContain('SUBTITLE_STEM_MISMATCH');
    expect(entry?.steps.map((s) => s.kind)).toEqual(['file', 'file', 'root-dir']);
    expect(entry?.expectedRootName).toBe('Dune (2021) {imdb-tt1160419}');
  });

  it('returns null for a strictly compliant movie', () => {
    const entry = buildMovieVerificationEntry({
      category: 'movies',
      currentRootName: 'Dune (2021) {imdb-tt1160419}',
      resolvedTitle: 'Dune',
      resolvedYear: 2021,
      imdbId: asImdbId('tt1160419'),
      files: ['Dune (2021) {imdb-tt1160419}.mkv', 'Dune (2021) {imdb-tt1160419}.en.srt']
    });
    expect(entry).toBeNull();
  });

  it('handles unresolved metadata, missing provider id, edition, specials, and invalid episodes', () => {
    const tvEntry = buildTvVerificationEntry({
      category: 'animated-series',
      currentRootName: 'Mystery Show',
      resolvedTitle: 'Mystery Show',
      edition: 'Uncut',
      unresolvedMetadata: true,
      seasonDirs: [
        {
          dirName: 'Specials',
          files: ['readme.txt', 'no-episode-number.mkv', 'Mystery.S00E01-part1.mkv']
        }
      ]
    });
    expect(tvEntry?.issues).toContain('UNRESOLVED_METADATA');
    expect(tvEntry?.issues).toContain('MISSING_PROVIDER_ID');
    expect(tvEntry?.expectedRootName).toContain('{edition-Uncut}');

    const movieEntry = buildMovieVerificationEntry({
      category: 'movies',
      currentRootName: 'Unknown Doc [1080p]',
      resolvedTitle: 'Unknown Doc',
      unresolvedMetadata: true,
      files: ['Unknown Doc [1080p].mkv']
    });
    expect(movieEntry?.issues).toContain('UNRESOLVED_METADATA');
    expect(movieEntry?.issues).toContain('MISSING_PROVIDER_ID');
  });

  it('strips trailing video extensions from movie folder names without polluting cleanTitle', () => {
    const parsed = parseLibraryRootName('Elysium (2013) {imdb-tt1535108} [4k, HDR, 10bit].mkv');
    expect(parsed.cleanTitle).toBe('Elysium');
    expect(parsed.year).toBe(2013);
    expect(parsed.imdbId).toBe(asImdbId('tt1535108'));
    expect(parsed.bracketTags).toEqual(['4k', 'HDR', '10bit']);

    const entry = buildMovieVerificationEntry({
      category: 'movies',
      currentRootName: 'Elysium (2013) {imdb-tt1535108} [4k, HDR, 10bit].mkv',
      resolvedTitle: parsed.cleanTitle,
      resolvedYear: parsed.year,
      imdbId: parsed.imdbId,
      files: ['Elysium (2013) {imdb-tt1535108} [4k, HDR, 10bit].mkv']
    });
    expect(entry?.expectedRootName).toBe('Elysium (2013) {imdb-tt1535108} [4k, HDR, 10bit]');
    expect(entry?.steps).toEqual([
      {
        kind: 'root-dir',
        fromRelative: 'Elysium (2013) {imdb-tt1535108} [4k, HDR, 10bit].mkv',
        toRelative: 'Elysium (2013) {imdb-tt1535108} [4k, HDR, 10bit]'
      }
    ]);
  });

  it('preserves leading bracketed titles like [REC] and ignores Part 1/2 inside movie titles', () => {
    const rec2 = parseLibraryRootName('[REC] 2 (2009) {imdb-tt1245112} [1080p]');
    expect(rec2.cleanTitle).toBe('[REC] 2');
    expect(rec2.year).toBe(2009);
    expect(rec2.bracketTags).toEqual(['1080p']);

    const rec3 = parseLibraryRootName('[REC] 3 Genesis (2012) {imdb-tt1649444} [1080p]');
    expect(rec3.cleanTitle).toBe('[REC] 3 Genesis');
    expect(rec3.year).toBe(2012);
    expect(rec3.bracketTags).toEqual(['1080p']);

    expect(
      buildMovieVerificationEntry({
        category: 'movies',
        currentRootName: '[REC] 2 (2009) {imdb-tt1245112} [1080p]',
        resolvedTitle: rec2.cleanTitle,
        resolvedYear: rec2.year,
        imdbId: rec2.imdbId,
        files: [
          '[REC] 2 (2009) {imdb-tt1245112} [1080p].mkv',
          '[REC] 2 (2009) {imdb-tt1245112} [1080p].spa.srt'
        ]
      })
    ).toBeNull();

    expect(
      buildMovieVerificationEntry({
        category: 'movies',
        currentRootName:
          'Harry Potter and the Deathly Hallows Part 1 (2010) {imdb-tt0926084} [1080p]',
        resolvedTitle: 'Harry Potter and the Deathly Hallows Part 1',
        resolvedYear: 2010,
        imdbId: asImdbId('tt0926084'),
        files: [
          'Harry Potter and the Deathly Hallows Part 1 (2010) {imdb-tt0926084} [1080p].mkv',
          'Harry Potter and the Deathly Hallows Part 1 (2010) {imdb-tt0926084} [1080p].spa.srt'
        ]
      })
    ).toBeNull();
  });

  it('flags and generates rename steps for folders and episodes with repeated years', () => {
    const entry = buildTvVerificationEntry({
      category: 'tv-shows',
      currentRootName: 'Foundation (2021) (2021) {tvdb-366972}',
      resolvedTitle: 'Foundation (2021)',
      resolvedYear: 2021,
      tvdbId: asTvdbId('366972'),
      seasonDirs: [
        {
          dirName: 'Season 01',
          files: ['Foundation (2021) (2021) - s01e08 - The Missing Piece.mkv']
        }
      ],
      episodeTitles: new Map([['1:8', 'The Missing Piece']])
    });

    expect(entry).not.toBeNull();
    expect(entry?.expectedRootName).toBe('Foundation (2021) {tvdb-366972}');
    expect(entry?.issues).toContain('NON_STANDARD_FILENAME');
    expect(entry?.steps).toEqual([
      {
        kind: 'file',
        fromRelative:
          'Foundation (2021) (2021) {tvdb-366972}/Season 01/Foundation (2021) (2021) - s01e08 - The Missing Piece.mkv',
        toRelative:
          'Foundation (2021) (2021) {tvdb-366972}/Season 01/Foundation (2021) - s01e08 - The Missing Piece.mkv'
      },
      {
        kind: 'root-dir',
        fromRelative: 'Foundation (2021) (2021) {tvdb-366972}',
        toRelative: 'Foundation (2021) {tvdb-366972}'
      }
    ]);
  });

  it('normalizes curly apostrophes identically across Organizer and Verifier (zero round-trip drift)', () => {
    const formatted = formatTvRelativePath({
      showTitle: 'Even the Student Council Has Its Holes!',
      year: 2026,
      tvdbId: asTvdbId('463051'),
      episode: {
        seasonNumber: 1,
        episodeStart: 5,
        episodeTitle: 'The Student Council’s Bonding Retreat!!'
      }
    });
    const normalized = formatted.replaceAll('\\', '/');
    expect(normalized).toBe(
      "Even the Student Council Has Its Holes! (2026) {tvdb-463051}/Season 01/Even the Student Council Has Its Holes! (2026) - s01e05 - The Student Council's Bonding Retreat!!.mkv"
    );

    const [rootDir, seasonDir, fileName] = normalized.split('/');
    const entry = buildTvVerificationEntry({
      category: 'animated-series',
      currentRootName: rootDir!,
      unresolvedMetadata: false,
      resolvedTitle: 'Even the Student Council Has Its Holes!',
      resolvedYear: 2026,
      tvdbId: asTvdbId('463051'),
      seasonDirs: [{ dirName: seasonDir!, files: [fileName!] }],
      episodeTitles: new Map([['1:5', 'The Student Council’s Bonding Retreat!!']])
    });
    expect(entry).toBeNull();
  });

  it('treats formatted movie filenames with curly quotes in title as compliant', () => {
    const formatted = formatMovieRelativePath({
      title: 'Schindler’s “List”',
      year: 1993,
      imdbId: asImdbId('tt0108052')
    });
    const normalized = formatted.replaceAll('\\', '/');
    expect(normalized).toBe(
      "Schindler's List (1993) {imdb-tt0108052}/Schindler's List (1993) {imdb-tt0108052}.mkv"
    );

    const [folderName, fileName] = normalized.split('/');
    const entry = buildMovieVerificationEntry({
      category: 'movies',
      currentRootName: folderName!,
      files: [fileName!],
      unresolvedMetadata: false,
      resolvedTitle: 'Schindler’s “List”',
      resolvedYear: 1993,
      imdbId: asImdbId('tt0108052')
    });
    expect(entry).toBeNull();
  });

  it('flags non-MKV files and companion subtitles in mixed TV seasons without touching MKVs', () => {
    const entry = buildTvVerificationEntry({
      category: 'tv-shows',
      currentRootName: 'Series A (2020) {tvdb-123}',
      resolvedTitle: 'Series A',
      resolvedYear: 2020,
      tvdbId: asTvdbId('123'),
      episodeTitles: new Map([['1:1', 'Pilot']]),
      seasonDirs: [
        {
          dirName: 'Season 01',
          files: [
            'Series A (2020) - s01e01 - Pilot.mkv',
            'Series A (2020) - s01e01 - Pilot.es.srt',
            'cap2.mp4',
            'cap2.es.srt',
            'random-clip.avi'
          ]
        }
      ],
      rootFiles: ['trailer.mov']
    });

    expect(entry).not.toBeNull();
    expect(entry?.issues).toContain('NON_MKV_CONTAINER');
    expect(entry?.steps).toEqual([
      {
        kind: 'move-to-input',
        fromRelative: 'Series A (2020) {tvdb-123}/trailer.mov',
        toRelative: 'Series A (2020) {tvdb-123}/trailer.mov'
      },
      {
        kind: 'move-to-input',
        fromRelative: 'Series A (2020) {tvdb-123}/Season 01/cap2.mp4',
        toRelative: 'Series A (2020) {tvdb-123}/Season 01/cap2.mp4'
      },
      {
        kind: 'move-to-input',
        fromRelative: 'Series A (2020) {tvdb-123}/Season 01/cap2.es.srt',
        toRelative: 'Series A (2020) {tvdb-123}/Season 01/cap2.es.srt'
      },
      {
        kind: 'move-to-input',
        fromRelative: 'Series A (2020) {tvdb-123}/Season 01/random-clip.avi',
        toRelative: 'Series A (2020) {tvdb-123}/Season 01/random-clip.avi'
      }
    ]);
  });

  it('assigns subtitles to longest matching video stem and suppresses root-dir when all movies are non-MKV', () => {
    const mixedMovie = buildMovieVerificationEntry({
      category: 'movies',
      currentRootName: 'Movie (2020) {imdb-tt0000001}',
      resolvedTitle: 'Movie',
      resolvedYear: 2020,
      imdbId: asImdbId('tt0000001'),
      files: [
        'Movie (2020) {imdb-tt0000001}.mkv',
        'Movie (2020) {imdb-tt0000001}.es.srt',
        'Movie.mp4'
      ]
    });
    expect(mixedMovie?.issues).toContain('NON_MKV_CONTAINER');
    expect(mixedMovie?.steps).toEqual([
      {
        kind: 'move-to-input',
        fromRelative: 'Movie (2020) {imdb-tt0000001}/Movie.mp4',
        toRelative: 'Movie (2020) {imdb-tt0000001}/Movie.mp4'
      }
    ]);

    const onlyMp4Movie = buildMovieVerificationEntry({
      category: 'movies',
      currentRootName: 'Wrong Name',
      resolvedTitle: 'Right Name',
      resolvedYear: 2021,
      imdbId: asImdbId('tt0000002'),
      files: ['Right Name (2021) {imdb-tt0000002}.mp4']
    });
    expect(onlyMp4Movie?.issues).toContain('NON_MKV_CONTAINER');
    expect(onlyMp4Movie?.steps).toEqual([
      {
        kind: 'move-to-input',
        fromRelative: 'Wrong Name/Right Name (2021) {imdb-tt0000002}.mp4',
        toRelative: 'Wrong Name/Right Name (2021) {imdb-tt0000002}.mp4'
      }
    ]);
  });

  it('detects all standard non-MKV video extensions (including .mpg, .mpeg, .vob, .wtv, .rmvb) as NON_MKV_CONTAINER', () => {
    const nonMkvExtensions = [
      '.mpg',
      '.mpeg',
      '.vob',
      '.asf',
      '.ogv',
      '.3gp',
      '.divx',
      '.mts',
      '.wtv',
      '.rmvb'
    ];
    for (const ext of nonMkvExtensions) {
      const entry = buildMovieVerificationEntry({
        category: 'movies',
        currentRootName: 'Malcolm Sample (2000) {imdb-tt0000009}',
        resolvedTitle: 'Malcolm Sample',
        resolvedYear: 2000,
        imdbId: asImdbId('tt0000009'),
        files: [`Malcolm Sample (2000) {imdb-tt0000009}${ext}`]
      });
      expect(entry?.issues).toContain('NON_MKV_CONTAINER');
    }
  });
});
