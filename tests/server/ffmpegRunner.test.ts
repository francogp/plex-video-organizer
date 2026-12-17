import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vite-plus/test';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn: spawnMock }));

import {
  asIso639_2Code,
  asItemId,
  type ExternalSubtitleFile,
  type ScannedItem
} from '../../src/domain/types.ts';
import {
  analyzeAudioVolume,
  buildFfmpegRemuxArgs,
  detectFfmpegVersion,
  isMissingTimestampRemuxError,
  measureLoudnormPass1,
  normalizeSubtitleToUtf8,
  probeMedia,
  resolveAutoTranscodePlan,
  runFfmpegRemux
} from '../../src/server/services/media/ffmpegRunner.ts';

describe('ffmpegRunner', () => {
  it('builds lossless V/A copy args with audio default, mov_text->srt conversion, and forced/sdh dispositions', () => {
    const item: ScannedItem = {
      id: asItemId('i1'),
      sourcePath: '/input/Movie.mp4',
      relativePath: 'Movie.mp4',
      fileName: 'Movie.mp4',
      mediaKind: 'movie',
      category: 'movies',
      include: true,
      parsedTitle: 'Movie',
      tags: [],
      probe: {
        formatName: 'mp4',
        durationSeconds: 120,
        sizeBytes: 1000,
        bitrateBps: 5000,
        videoStreams: [{ index: 0, codecName: 'h264', width: 1920, height: 1080 }],
        audioStreams: [
          {
            index: 1,
            streamOrder: 0,
            codecName: 'aac',
            language: asIso639_2Code('eng'),
            channels: 2,
            isDefault: false
          },
          {
            index: 2,
            streamOrder: 1,
            codecName: 'aac',
            language: asIso639_2Code('spa'),
            channels: 2,
            isDefault: true
          }
        ],
        subtitleStreams: [
          {
            index: 3,
            streamOrder: 0,
            codecName: 'mov_text',
            language: asIso639_2Code('eng'),
            isForced: false,
            isHearingImpaired: true
          }
        ]
      },
      externalSubtitles: [
        {
          path: '/input/Movie.es.forced.srt',
          relativePath: 'Movie.es.forced.srt',
          extension: '.srt',
          language: asIso639_2Code('spa'),
          isForced: true,
          isHearingImpaired: false,
          isLanguageAmbiguous: false
        }
      ],
      candidates: [],
      episodeOrder: 'aired',
      trackSelection: {
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: false },
          { streamOrder: 1, include: true, language: asIso639_2Code('spa'), isDefault: true }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [0],
        externalSubtitleOrder: ['/input/Movie.es.forced.srt'],
        needsUserPrompt: false
      },
      warnings: []
    };

    const args = buildFfmpegRemuxArgs(item, '/input/Movie.organizing.j1.i1.tmp.mkv', [
      { sub: item.externalSubtitles[0]!, inputPath: '/input/Movie.es.forced.srt' }
    ]);

    expect(args).toContain('-c:v');
    expect(args).toContain('copy');
    expect(args).toContain('-c:a');
    expect(args).toContain('0:V:0');
    expect(args).toContain('-disposition:a:0');
    expect(args).toContain('-disposition:a:1');
    expect(args).toContain('default');
    expect(args).not.toContain('-disposition:a');
    expect(args).toContain('-c:s:0');
    expect(args).toContain('srt');
    expect(args).toContain('hearing_impaired');
    expect(args).toContain('-c:s:1');
    expect(args).toContain('forced');
    expect(args).toContain('ORIGINAL_FILENAME=Movie.mp4');
    expect(args).not.toContain('ORIGINAL_PATH=Movie.mp4');

    // Also verify 'replace' and 'selected-only' modes with default audio fallback
    const replaceArgs = buildFfmpegRemuxArgs(
      {
        ...item,
        relativePath: 'Releases/Movie.mp4',
        trackSelection: {
          ...item.trackSelection,
          audioTracks: [
            { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: false }
          ],
          subtitleMergeMode: 'replace'
        }
      },
      '/input/out.tmp.mkv',
      []
    );
    expect(replaceArgs).toContain('ORIGINAL_FILENAME=Movie.mp4');
    expect(replaceArgs).toContain('ORIGINAL_PATH=Releases/Movie.mp4');
    expect(replaceArgs).toContain('-disposition:a:0');
    expect(replaceArgs).not.toContain('-c:s:0');

    const selectedArgs = buildFfmpegRemuxArgs(
      {
        ...item,
        trackSelection: {
          ...item.trackSelection,
          subtitleMergeMode: 'selected-only',
          includedInternalSubtitles: [0]
        }
      },
      '/input/out2.tmp.mkv',
      []
    );
    expect(selectedArgs).toContain('-c:s:0');
  });

  it('analyzes volumedetect/loudnorm via ffmpeg and builds peak/loudnorm/lossless/2.0 args', async () => {
    function mockFfmpegStderr(stderrText: string, exitCode = 0): void {
      spawnMock.mockImplementationOnce(() => {
        const proc = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
        proc.stderr = new EventEmitter();
        queueMicrotask(() => {
          proc.stderr.emit('data', Buffer.from(stderrText, 'utf8'));
          proc.emit('close', exitCode);
        });
        return proc;
      });
    }

    mockFfmpegStderr(
      '[Parsed_volumedetect_0] mean_volume: -16.0 dB\n[Parsed_volumedetect_0] max_volume: -5.0 dB\n'
    );
    const peakAnalysis = await analyzeAudioVolume('/input/Movie.mkv', 0);
    expect(peakAnalysis).toEqual({
      streamOrder: 0,
      meanVolumeDb: -16,
      maxVolumeDb: -5,
      suggestion: 'peak-gain',
      recommendedGainDb: 4
    });

    mockFfmpegStderr(
      '[Parsed_volumedetect_0] mean_volume: -25.0 dB\n[Parsed_volumedetect_0] max_volume: -4.0 dB\n'
    );
    const quietAnalysis = await analyzeAudioVolume('/input/Movie.mkv', 0);
    expect(quietAnalysis?.suggestion).toBe('loudnorm');

    mockFfmpegStderr(
      '[Parsed_volumedetect_0] mean_volume: -14.0 dB\n[Parsed_volumedetect_0] max_volume: -0.5 dB\n'
    );
    const okAnalysis = await analyzeAudioVolume('/input/Movie.mkv', 0);
    expect(okAnalysis?.suggestion).toBe('ok');

    mockFfmpegStderr('no metrics');
    await expect(analyzeAudioVolume('/input/Movie.mkv', 0)).resolves.toBeNull();

    mockFfmpegStderr(
      '[Parsed_volumedetect_0] mean_volume: -14.0 dB\n[Parsed_volumedetect_0] max_volume: -0.5 dB\n'
    );
    const volProgressUpdates: number[] = [];
    const withProgress = await analyzeAudioVolume('/input/Movie.mkv', 0, 10, (u) =>
      volProgressUpdates.push(u.percent)
    );
    expect(withProgress?.suggestion).toBe('ok');
    expect(volProgressUpdates).toContain(100);

    mockFfmpegStderr(
      'noise\n{\n"input_i": "-24.50",\n"input_tp": "-4.20",\n"input_lra": "8.10",\n"input_thresh": "-35.00",\n"target_offset": "0.50"\n}\n'
    );
    const loudnormJson = await measureLoudnormPass1('/input/Movie.mkv', 0, true);
    expect(loudnormJson.inputI).toBe('-24.50');

    mockFfmpegStderr('invalid');
    await expect(measureLoudnormPass1('/input/Movie.mkv', 0, false)).rejects.toThrow(
      'Failed to parse loudnorm pass 1'
    );

    mockFfmpegStderr('encoder error', 1);
    await expect(analyzeAudioVolume('/input/Movie.mkv', 0)).rejects.toThrow(
      /ffmpeg exited with code 1/
    );

    const peakItem: ScannedItem = {
      id: asItemId('i-peak'),
      sourcePath: '/input/Movie.mkv',
      relativePath: 'Movie.mkv',
      fileName: 'Movie.mkv',
      mediaKind: 'movie',
      category: 'movies',
      include: true,
      parsedTitle: 'Movie',
      tags: [],
      probe: {
        formatName: 'matroska',
        durationSeconds: 120,
        sizeBytes: 1000,
        bitrateBps: 5000,
        videoStreams: [{ index: 0, codecName: 'h264', width: 1920, height: 1080 }],
        audioStreams: [
          {
            index: 1,
            streamOrder: 0,
            codecName: 'eac3',
            language: asIso639_2Code('eng'),
            channels: 6,
            isDefault: true
          }
        ],
        subtitleStreams: [],
        audioAnalysis: [
          {
            streamOrder: 0,
            meanVolumeDb: -18,
            maxVolumeDb: -5,
            suggestion: 'peak-gain',
            recommendedGainDb: 4
          }
        ]
      },
      externalSubtitles: [],
      candidates: [],
      episodeOrder: 'aired',
      trackSelection: {
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: true }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false,
        audioNormalization: { mode: 'peak', codec: 'auto', downmixStereo: true }
      },
      warnings: []
    };

    const peakArgs = buildFfmpegRemuxArgs(peakItem, '/input/out.tmp.mkv', []);
    expect(peakArgs.slice(0, 3)).toEqual(['-y', '-threads', '0']);
    expect(peakArgs).toContain('-c:v');
    expect(peakArgs).toContain('copy');
    expect(peakArgs).toContain('-filter:a:0');
    expect(peakArgs).toContain('volume=4dB');
    expect(peakArgs).toContain('-c:a:0');
    expect(peakArgs).toContain('eac3');
    expect(peakArgs).toContain('-ac:a:0');
    expect(peakArgs).toContain('2');

    const loudnormArgs = buildFfmpegRemuxArgs(
      {
        ...peakItem,
        trackSelection: {
          ...peakItem.trackSelection,
          audioNormalization: { mode: 'loudnorm', codec: 'flac', downmixStereo: false }
        }
      },
      '/input/out.tmp.mkv',
      [],
      new Map([[0, loudnormJson]])
    );
    expect(loudnormArgs.join(' ')).toContain('measured_I=-24.50');
    expect(loudnormArgs).toContain('flac');

    const zeroGainPeakArgs = buildFfmpegRemuxArgs(
      {
        ...peakItem,
        probe: {
          ...peakItem.probe,
          audioStreams: [
            {
              index: 1,
              streamOrder: 0,
              codecName: 'opus',
              language: asIso639_2Code('eng'),
              channels: 2,
              isDefault: true
            }
          ],
          audioAnalysis: [
            {
              streamOrder: 0,
              meanVolumeDb: -15,
              maxVolumeDb: -1,
              suggestion: 'ok',
              recommendedGainDb: 0
            }
          ]
        },
        trackSelection: {
          ...peakItem.trackSelection,
          audioNormalization: { mode: 'peak', codec: 'auto', downmixStereo: false }
        }
      },
      '/input/out.tmp.mkv',
      []
    );
    expect(zeroGainPeakArgs).toContain('-c:a:0');
    expect(zeroGainPeakArgs).toContain('copy');

    const singlePassLoudnormArgs = buildFfmpegRemuxArgs(
      {
        ...peakItem,
        probe: {
          ...peakItem.probe,
          audioStreams: [
            {
              index: 1,
              streamOrder: 0,
              codecName: 'opus',
              language: asIso639_2Code('eng'),
              channels: 2,
              isDefault: true
            }
          ]
        },
        trackSelection: {
          ...peakItem.trackSelection,
          audioNormalization: { mode: 'loudnorm', codec: 'auto', downmixStereo: false }
        }
      },
      '/input/out.tmp.mkv',
      []
    );
    expect(singlePassLoudnormArgs).toContain('libopus');
    expect(singlePassLoudnormArgs.join(' ')).toContain('loudnorm=I=');

    const dtsFallbackArgs = buildFfmpegRemuxArgs(
      {
        ...peakItem,
        probe: {
          ...peakItem.probe,
          audioStreams: [
            {
              index: 1,
              streamOrder: 0,
              codecName: 'dts',
              language: asIso639_2Code('eng'),
              channels: 6,
              isDefault: true
            }
          ]
        },
        trackSelection: {
          ...peakItem.trackSelection,
          audioNormalization: { mode: 'loudnorm', codec: 'auto', downmixStereo: false }
        }
      },
      '/input/out.tmp.mkv',
      []
    );
    expect(dtsFallbackArgs).toContain('ac3');

    const aacSurroundArgs = buildFfmpegRemuxArgs(
      {
        ...peakItem,
        trackSelection: {
          ...peakItem.trackSelection,
          audioNormalization: { mode: 'loudnorm', codec: 'aac', downmixStereo: false }
        }
      },
      '/input/out.tmp.mkv',
      []
    );
    expect(aacSurroundArgs).toContain('aac');
    expect(aacSurroundArgs).toContain('384k');

    const mp3AutoArgs = buildFfmpegRemuxArgs(
      {
        ...peakItem,
        probe: {
          ...peakItem.probe,
          audioStreams: [
            {
              index: 1,
              streamOrder: 0,
              codecName: 'mp3',
              language: asIso639_2Code('eng'),
              channels: 2,
              isDefault: true
            }
          ]
        },
        trackSelection: {
          ...peakItem.trackSelection,
          audioNormalization: { mode: 'loudnorm', codec: 'auto', downmixStereo: false }
        }
      },
      '/input/out.tmp.mkv',
      []
    );
    expect(mp3AutoArgs).toContain('libmp3lame');
  });

  it('normalizes Windows-1252 and UTF-16LE subtitle files to UTF-8', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-sub-'));
    try {
      const win1252Path = path.join(tmpDir, 'latino.es.srt');
      await fs.writeFile(
        win1252Path,
        Buffer.from([0x31, 0x0a, 0xe1, 0xe9, 0xed, 0xf3, 0xfa, 0xf1])
      );
      const res1 = await normalizeSubtitleToUtf8(
        {
          path: win1252Path,
          relativePath: 'latino.es.srt',
          extension: '.srt',
          language: asIso639_2Code('spa'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false
        },
        tmpDir
      );
      expect(res1.tempCreated).toBeDefined();
      await expect(fs.readFile(res1.inputPath, 'utf8')).resolves.toBe('1\náéíóúñ');

      const utf16Path = path.join(tmpDir, 'u16.en.srt');
      const u16Body = Buffer.from('Hello', 'utf16le');
      await fs.writeFile(utf16Path, Buffer.concat([Buffer.from([0xff, 0xfe]), u16Body]));
      const res2 = await normalizeSubtitleToUtf8(
        {
          path: utf16Path,
          relativePath: 'u16.en.srt',
          extension: '.srt',
          language: asIso639_2Code('eng'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false
        },
        tmpDir
      );
      expect(res2.tempCreated).toBeDefined();
      await expect(fs.readFile(res2.inputPath, 'utf8')).resolves.toBe('Hello');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('probes media via ffprobe and streams ffmpeg remux progress and errors', async () => {
    const makeFakeChild = (stdoutData: string, stderrData: string, exitCode: number) => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter()
      });
      queueMicrotask(() => {
        if (stdoutData) {
          child.stdout.emit('data', Buffer.from(stdoutData, 'utf8'));
        }
        if (stderrData) {
          child.stderr.emit('data', Buffer.from(stderrData, 'utf8'));
        }
        child.emit('close', exitCode);
      });
      return child;
    };

    spawnMock.mockImplementationOnce(() =>
      makeFakeChild(
        JSON.stringify({
          format: { format_name: 'matroska', duration: '120', size: '1000', bit_rate: '50000' },
          streams: [
            { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
            {
              index: 1,
              codec_type: 'audio',
              codec_name: 'aac',
              channels: 2,
              tags: { language: 'eng' },
              disposition: { default: 1 }
            },
            {
              index: 2,
              codec_type: 'subtitle',
              codec_name: 'subrip',
              tags: { language: 'spa' },
              disposition: { forced: 1 }
            }
          ]
        }),
        '',
        0
      )
    );

    const probed = await probeMedia('/input/Movie.mkv');
    expect(probed.formatName).toBe('matroska');
    expect(probed.videoStreams).toHaveLength(1);
    expect(probed.audioStreams[0]?.language).toBe('eng');
    expect(probed.subtitleStreams[0]?.isForced).toBe(true);

    // Remux progress + completion
    spawnMock.mockImplementationOnce(() =>
      makeFakeChild('speed=1.5x\nout_time_us=50000000\nout_time_us=100000000\n', '', 0)
    );
    const percents: number[] = [];
    const remuxUpdates: { readonly outTimeSec?: number; readonly speed?: number }[] = [];
    await runFfmpegRemux(['-i', 'in.mkv', 'out.mkv'], 100, (p, _eta, update) => {
      percents.push(p);
      if (update) {
        remuxUpdates.push(update);
      }
    });
    expect(percents).toContain(50);
    expect(percents.at(-1)).toBe(100);
    expect(remuxUpdates[0]?.outTimeSec).toBe(50);
    expect(remuxUpdates[0]?.speed).toBe(1.5);

    // Loudnorm pass 1 progress + ETA
    spawnMock.mockImplementationOnce(() =>
      makeFakeChild(
        'speed=2.0x\nout_time_us=50000000\n',
        '{\n"input_i": "-20.00",\n"input_tp": "-2.00",\n"input_lra": "6.00",\n"input_thresh": "-30.00",\n"target_offset": "0.10"\n}\n',
        0
      )
    );
    const pass1Updates: {
      readonly percent: number;
      readonly etaSeconds?: number;
      readonly outTimeSec?: number;
      readonly speed?: number;
    }[] = [];
    const pass1Measured = await measureLoudnormPass1('/input/Movie.mkv', 0, false, 100, (u) => {
      pass1Updates.push(u);
    });
    expect(pass1Measured.inputI).toBe('-20.00');
    expect(pass1Updates[0]?.percent).toBe(50);
    expect(pass1Updates[0]?.etaSeconds).toBe(25);
    expect(pass1Updates[0]?.outTimeSec).toBe(50);
    expect(pass1Updates[0]?.speed).toBe(2);
    expect(pass1Updates.at(-1)?.percent).toBe(100);

    // Fallback ETA from elapsed time when speed= is absent
    spawnMock.mockImplementationOnce(() =>
      makeFakeChild(
        'speed=N/A\nout_time_us=bad\nout_time_us=50000000\n',
        '{\n"input_i": "-21.00",\n"input_tp": "-2.00",\n"input_lra": "6.00",\n"input_thresh": "-30.00",\n"target_offset": "0.10"\n}\n',
        0
      )
    );
    const fallbackUpdates: { readonly percent: number; readonly etaSeconds?: number }[] = [];
    await measureLoudnormPass1('/input/Movie.mkv', 0, false, 100, (u) => fallbackUpdates.push(u));
    expect(fallbackUpdates[0]?.percent).toBe(50);
    expect(fallbackUpdates[0]?.etaSeconds).toBeTypeOf('number');

    // Non-zero exit rejects with stderr message
    spawnMock.mockImplementationOnce(() => makeFakeChild('', 'Invalid stream', 1));
    await expect(runFfmpegRemux(['-i', 'bad.mkv'], 10, () => {})).rejects.toThrow(
      'ffmpeg exited with code 1'
    );

    // probeMedia non-zero exit rejects
    spawnMock.mockImplementationOnce(() => makeFakeChild('', 'probe failed', 1));
    await expect(probeMedia('/input/bad.mkv')).rejects.toThrow('ffprobe exited with code 1');

    // probeMedia handles empty format/streams, attached_pic, bitDepth, and language aliases
    spawnMock.mockImplementationOnce(() =>
      makeFakeChild(
        JSON.stringify({
          streams: [
            { codec_type: 'video', bits_per_raw_sample: '10', disposition: { attached_pic: 0 } },
            { codec_type: 'video', disposition: { attached_pic: 1 } },
            { codec_type: 'audio', tags: { language: 'es' } },
            { codec_type: 'subtitle', tags: { language: 'zz' } }
          ]
        }),
        '',
        0
      )
    );
    const sparseProbe = await probeMedia('/input/sparse.mkv');
    expect(sparseProbe.formatName).toBe('unknown');
    expect(sparseProbe.videoStreams).toHaveLength(1);
    expect(sparseProbe.videoStreams[0]?.bitDepth).toBe(10);
    expect(sparseProbe.audioStreams[0]?.language).toBe('spa');
    expect(sparseProbe.subtitleStreams[0]?.language).toBe('und');

    // probeMedia infers 10-bit depth from pix_fmt and profile when bits_per_raw_sample is absent
    spawnMock.mockImplementationOnce(() =>
      makeFakeChild(
        JSON.stringify({
          streams: [
            {
              codec_type: 'video',
              codec_name: 'hevc',
              pix_fmt: 'yuv420p10le',
              width: 3840,
              height: 1600,
              disposition: { default: 1 }
            },
            {
              codec_type: 'video',
              codec_name: 'hevc',
              profile: 'Main 10',
              width: 1920,
              height: 1080
            }
          ]
        }),
        '',
        0
      )
    );
    const inferredBitDepthProbe = await probeMedia('/input/hevc10.mkv');
    expect(inferredBitDepthProbe.videoStreams[0]?.bitDepth).toBe(10);
    expect(inferredBitDepthProbe.videoStreams[0]?.isDefault).toBe(true);
    expect(inferredBitDepthProbe.videoStreams[1]?.bitDepth).toBe(10);
    expect(inferredBitDepthProbe.videoStreams[1]?.isDefault).toBeUndefined();

    // VobSub .sub + .idx passes .idx directly without temp copy
    const idxRes = await normalizeSubtitleToUtf8(
      {
        path: '/in/movie.en.sub',
        relativePath: 'movie.en.sub',
        extension: '.sub',
        language: asIso639_2Code('eng'),
        isForced: false,
        isHearingImpaired: false,
        isLanguageAmbiguous: false,
        idxPairPath: '/in/movie.en.idx'
      },
      '/in'
    );
    expect(idxRes.inputPath).toBe('/in/movie.en.idx');

    // UTF-8 subtitle needs no temp file
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-utf8-'));
    try {
      const utf8Sub = path.join(tmpDir, 'ok.en.srt');
      await fs.writeFile(utf8Sub, '1\n00:00:01,000 --> 00:00:02,000\nHi\n', 'utf8');
      const res = await normalizeSubtitleToUtf8(
        {
          path: utf8Sub,
          relativePath: 'ok.en.srt',
          extension: '.srt',
          language: asIso639_2Code('eng'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false
        },
        tmpDir
      );
      expect(res.tempCreated).toBeUndefined();
      expect(res.inputPath).toBe(utf8Sub);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('parses and detects ffmpeg version output safely', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      kill: vi.fn()
    });
    spawnMock.mockReturnValueOnce(child);
    const pending = detectFfmpegVersion();
    child.stdout.emit('data', Buffer.from('ffmpeg version 8.0-static Copyright (c) 2000-2025\n'));
    child.emit('close', 0);
    await expect(pending).resolves.toBe('8.0-static');

    const badChild = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      kill: vi.fn()
    });
    spawnMock.mockReturnValueOnce(badChild);
    const badPending = detectFfmpegVersion();
    badChild.stdout.emit('data', Buffer.from('unexpected output\n'));
    badChild.emit('close', 0);
    await expect(badPending).resolves.toBeNull();

    const failChild = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      kill: vi.fn()
    });
    spawnMock.mockReturnValueOnce(failChild);
    const failPending = detectFfmpegVersion();
    failChild.emit('error', new Error('ENOENT'));
    await expect(failPending).resolves.toBeNull();
  });

  it('extracts detailed audio profile, layout, bitrate, sample rate, and disposition flags in probeMedia', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn()
    });
    spawnMock.mockReturnValueOnce(child);
    const pending = probeMedia('/input/Foundation.S03E08.mp4');
    child.stdout.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          format: {
            format_name: 'mov,mp4',
            duration: '3000',
            size: '1000000',
            bit_rate: '5000000'
          },
          streams: [
            {
              index: 1,
              codec_type: 'audio',
              codec_name: 'eac3',
              profile: 'Dolby Digital Plus + Dolby Atmos',
              channels: 6,
              channel_layout: '5.1(side)',
              bit_rate: '768000',
              sample_rate: '48000',
              disposition: { default: 1, original: 1 },
              tags: { language: 'eng' }
            },
            {
              index: 2,
              codec_type: 'audio',
              codec_name: 'eac3',
              channels: 6,
              channel_layout: '5.1(side)',
              bit_rate: '384000',
              sample_rate: '48000',
              disposition: { default: 0, visual_impaired: 1 },
              tags: { language: 'eng', title: 'Audio Description' }
            }
          ]
        })
      )
    );
    child.emit('close', 0);

    const summary = await pending;
    expect(summary.audioStreams[0]).toMatchObject({
      profile: 'Dolby Digital Plus + Dolby Atmos',
      channelLayout: '5.1(side)',
      bitrateBps: 768_000,
      sampleRateHz: 48_000,
      isOriginal: true
    });
    expect(summary.audioStreams[1]).toMatchObject({
      bitrateBps: 384_000,
      isAudioDescription: true,
      title: 'Audio Description'
    });
  });

  it('applies container-aware MKV remux hardening flags for AVI, MPEG-4 ASP, MP4, and Cues reservation', () => {
    const baseItem: ScannedItem = {
      id: asItemId('i-harden'),
      sourcePath: '/input/Movie.avi',
      relativePath: 'Movie.avi',
      fileName: 'Movie.avi',
      mediaKind: 'movie',
      category: 'movies',
      include: true,
      parsedTitle: 'Movie',
      tags: [],
      probe: {
        formatName: 'avi',
        durationSeconds: 120,
        sizeBytes: 1000,
        bitrateBps: 5000,
        videoStreams: [{ index: 0, codecName: 'mpeg4', width: 720, height: 480 }],
        audioStreams: [
          {
            index: 1,
            streamOrder: 0,
            codecName: 'mp3',
            language: asIso639_2Code('eng'),
            channels: 2,
            isDefault: true
          }
        ],
        subtitleStreams: []
      },
      externalSubtitles: [],
      candidates: [],
      episodeOrder: 'aired',
      trackSelection: {
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: true }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      },
      warnings: []
    };

    // 1. AVI + mpeg4: -fflags +genpts immediately before -i, -bsf:v mpeg4_unpack_bframes after -c:v copy, make_non_negative
    const aviMpeg4Args = buildFfmpegRemuxArgs(baseItem, '/input/out.tmp.mkv', []);
    const inputIdx = aviMpeg4Args.indexOf('-i');
    expect(aviMpeg4Args.slice(inputIdx - 2, inputIdx + 1)).toEqual(['-fflags', '+genpts', '-i']);
    const cvCopyIdx = aviMpeg4Args.indexOf('-c:v');
    expect(aviMpeg4Args.slice(cvCopyIdx, cvCopyIdx + 4)).toEqual([
      '-c:v',
      'copy',
      '-bsf:v',
      'mpeg4_unpack_bframes'
    ]);
    const avoidNegIdx = aviMpeg4Args.indexOf('-avoid_negative_ts');
    expect(aviMpeg4Args.slice(avoidNegIdx, avoidNegIdx + 2)).toEqual([
      '-avoid_negative_ts',
      'make_non_negative'
    ]);

    // 2. AVI + h264: -fflags +genpts present, no -bsf:v / mpeg4_unpack_bframes
    const aviH264Args = buildFfmpegRemuxArgs(
      {
        ...baseItem,
        probe: {
          ...baseItem.probe,
          videoStreams: [{ index: 0, codecName: 'h264', width: 1920, height: 1080 }]
        }
      },
      '/input/out.tmp.mkv',
      []
    );
    const h264InputIdx = aviH264Args.indexOf('-i');
    expect(aviH264Args.slice(h264InputIdx - 2, h264InputIdx + 1)).toEqual([
      '-fflags',
      '+genpts',
      '-i'
    ]);
    expect(aviH264Args).not.toContain('-bsf:v');
    expect(aviH264Args).not.toContain('mpeg4_unpack_bframes');

    // 3. Extension fallback only when formatName is empty or 'unknown'
    const unknownAviArgs = buildFfmpegRemuxArgs(
      {
        ...baseItem,
        sourcePath: '/input/Legacy.avi',
        probe: { ...baseItem.probe, formatName: 'unknown' }
      },
      '/input/out.tmp.mkv',
      []
    );
    expect(unknownAviArgs).toContain('-fflags');
    expect(unknownAviArgs).toContain('+genpts');

    const misnamedMkvArgs = buildFfmpegRemuxArgs(
      {
        ...baseItem,
        sourcePath: '/input/Misnamed.avi',
        probe: {
          ...baseItem.probe,
          formatName: 'matroska,webm',
          videoStreams: [{ index: 0, codecName: 'h264', width: 1280, height: 720 }]
        }
      },
      '/input/out.tmp.mkv',
      []
    );
    expect(misnamedMkvArgs).not.toContain('-fflags');
    expect(misnamedMkvArgs).not.toContain('+genpts');

    const matroskaMpeg4Args = buildFfmpegRemuxArgs(
      {
        ...baseItem,
        sourcePath: '/input/Married.avi',
        probe: { ...baseItem.probe, formatName: 'matroska,webm' }
      },
      '/input/out.tmp.mkv',
      []
    );
    expect(matroskaMpeg4Args).toContain('-fflags');
    expect(matroskaMpeg4Args).toContain('+genpts');
    expect(matroskaMpeg4Args).toContain('mpeg4_unpack_bframes');

    const recoveryFallbackArgs = buildFfmpegRemuxArgs(
      {
        ...baseItem,
        sourcePath: '/input/Married.avi',
        probe: { ...baseItem.probe, formatName: 'matroska,webm' }
      },
      '/input/out.tmp.mkv',
      [],
      undefined,
      { forceGenpts: true, disableMpeg4UnpackBframes: true }
    );
    expect(recoveryFallbackArgs).toContain('-fflags');
    expect(recoveryFallbackArgs).toContain('+genpts');
    expect(recoveryFallbackArgs).not.toContain('mpeg4_unpack_bframes');

    expect(
      isMissingTimestampRemuxError(
        new Error("[matroska] Can't write packet with unknown timestamp")
      )
    ).toBe(true);
    expect(
      isMissingTimestampRemuxError(new Error('Timestamps are unset in a packet for stream 0.'))
    ).toBe(true);
    expect(isMissingTimestampRemuxError(new Error('No space left on device'))).toBe(false);

    // 3b. MPEG-1 Program Stream (.mpg and misnamed .avi) receives -fflags +genpts without mpeg4_unpack_bframes
    const mpegPsArgs = buildFfmpegRemuxArgs(
      {
        ...baseItem,
        sourcePath: '/input/Dirty Magazine.avi',
        probe: {
          ...baseItem.probe,
          formatName: 'mpeg',
          videoStreams: [{ index: 0, codecName: 'mpeg1video', width: 352, height: 240 }]
        }
      },
      '/input/out.tmp.mkv',
      []
    );
    const mpegInputIdx = mpegPsArgs.indexOf('-i');
    expect(mpegPsArgs.slice(mpegInputIdx - 2, mpegInputIdx + 1)).toEqual([
      '-fflags',
      '+genpts',
      '-i'
    ]);
    expect(mpegPsArgs).not.toContain('mpeg4_unpack_bframes');

    const unknownMpgArgs = buildFfmpegRemuxArgs(
      {
        ...baseItem,
        sourcePath: '/input/Family Reunion.mpg',
        probe: { ...baseItem.probe, formatName: 'unknown' }
      },
      '/input/out.tmp.mkv',
      []
    );
    expect(unknownMpgArgs).toContain('-fflags');
    expect(unknownMpgArgs).toContain('+genpts');

    // 4. MP4 & MKV Cues reservation scaling + unconditional make_non_negative
    const mp4LongArgs = buildFfmpegRemuxArgs(
      {
        ...baseItem,
        sourcePath: '/input/Movie.mp4',
        probe: {
          ...baseItem.probe,
          formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
          durationSeconds: 10_800,
          videoStreams: [{ index: 0, codecName: 'h264', width: 1920, height: 1080 }]
        }
      },
      '/input/out.tmp.mkv',
      []
    );
    expect(mp4LongArgs).not.toContain('-fflags');
    expect(mp4LongArgs).not.toContain('-bsf:v');
    const mp4AvoidIdx = mp4LongArgs.indexOf('-avoid_negative_ts');
    expect(mp4LongArgs.slice(mp4AvoidIdx, mp4AvoidIdx + 7)).toEqual([
      '-avoid_negative_ts',
      'make_non_negative',
      '-reserve_index_space',
      '802816',
      '-cues_to_front',
      '1',
      '-progress'
    ]);

    const shortMkvArgs = buildFfmpegRemuxArgs(
      {
        ...baseItem,
        sourcePath: '/input/Short.mkv',
        probe: {
          ...baseItem.probe,
          formatName: 'matroska',
          durationSeconds: 120,
          videoStreams: [{ index: 0, codecName: 'hevc', width: 3840, height: 2160 }]
        }
      },
      '/input/out.tmp.mkv',
      []
    );
    const shortReserveIdx = shortMkvArgs.indexOf('-reserve_index_space');
    expect(shortMkvArgs[shortReserveIdx + 1]).toBe('278528');

    for (const edgeDuration of [0, Number.NaN, Number.POSITIVE_INFINITY]) {
      const edgeArgs = buildFfmpegRemuxArgs(
        {
          ...baseItem,
          sourcePath: '/input/Edge.mkv',
          probe: {
            ...baseItem.probe,
            formatName: 'matroska',
            durationSeconds: edgeDuration,
            videoStreams: [{ index: 0, codecName: 'h264', width: 1920, height: 1080 }]
          }
        },
        '/input/out.tmp.mkv',
        []
      );
      const edgeReserveIdx = edgeArgs.indexOf('-reserve_index_space');
      expect(edgeArgs[edgeReserveIdx + 1]).toBe('131072');
    }

    const manyTrackSubs = Array.from({ length: 43 }, (_, idx) => ({
      index: idx + 5,
      streamOrder: idx,
      codecName: 'subrip',
      language: asIso639_2Code('eng'),
      isDefault: false,
      isForced: false,
      isHearingImpaired: false
    }));
    const manyTrackAudio = Array.from({ length: 4 }, (_, idx) => ({
      index: idx + 1,
      streamOrder: idx,
      codecName: 'truehd',
      language: asIso639_2Code('jpn'),
      channels: 8,
      isDefault: idx === 0
    }));
    const manyTrackArgs = buildFfmpegRemuxArgs(
      {
        ...baseItem,
        sourcePath: '/input/Paprika.mkv',
        probe: {
          ...baseItem.probe,
          formatName: 'matroska',
          durationSeconds: 5400,
          videoStreams: [{ index: 0, codecName: 'hevc', width: 3840, height: 2160 }],
          audioStreams: manyTrackAudio,
          subtitleStreams: manyTrackSubs
        },
        trackSelection: {
          ...baseItem.trackSelection,
          audioTracks: manyTrackAudio.map((a) => ({
            streamOrder: a.streamOrder,
            include: true,
            language: a.language,
            isDefault: a.isDefault
          })),
          includedInternalSubtitles: manyTrackSubs.map((s) => s.streamOrder)
        }
      },
      '/input/out.tmp.mkv',
      []
    );
    const manyTrackReserveIdx = manyTrackArgs.indexOf('-reserve_index_space');
    expect(manyTrackArgs[manyTrackReserveIdx + 1]).toBe('917504');
  });

  it('auto-transcodes legacy RealMedia codecs (rv40->h264, cook/atrac3->aac) with selective copy and explicit codec override', () => {
    const rmvbItem: ScannedItem = {
      id: asItemId('i-rmvb'),
      sourcePath: '/input/Spartacus.s01e02.rmvb',
      relativePath: 'Spartacus.s01e02.rmvb',
      fileName: 'Spartacus.s01e02.rmvb',
      mediaKind: 'tv',
      category: 'tv-shows',
      include: true,
      parsedTitle: 'Spartacus',
      tags: [],
      probe: {
        formatName: 'rm',
        durationSeconds: 3180,
        sizeBytes: 183_000_000,
        bitrateBps: 459_000,
        videoStreams: [{ index: 1, codecName: 'rv40', width: 624, height: 352 }],
        audioStreams: [
          {
            index: 0,
            streamOrder: 0,
            codecName: 'cook',
            language: asIso639_2Code('eng'),
            channels: 2,
            sampleRateHz: 22_050,
            isDefault: true
          }
        ],
        subtitleStreams: []
      },
      externalSubtitles: [],
      candidates: [],
      episodeOrder: 'aired',
      trackSelection: {
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: true }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      },
      warnings: []
    };

    const plan = resolveAutoTranscodePlan(rmvbItem);
    expect(plan).toEqual({
      video: { from: 'rv40', to: 'h264' },
      audio: [{ streamOrder: 0, from: 'cook', to: 'aac' }],
      summary: 'rv40 -> h264, cook -> aac'
    });

    const rmvbArgs = buildFfmpegRemuxArgs(rmvbItem, '/input/out.tmp.mkv', [], undefined, {
      videoThreads: 2
    });
    expect(rmvbArgs).toContain('-fflags');
    expect(rmvbArgs).toContain('+genpts');
    expect(rmvbArgs).not.toContain('mpeg4_unpack_bframes');
    expect(rmvbArgs).not.toContain('copy');
    const threadsIdx = rmvbArgs.indexOf('-threads');
    expect(rmvbArgs[threadsIdx + 1]).toBe('2');
    expect(rmvbArgs).toContain('libx264');
    expect(rmvbArgs).toContain('-fps_mode');
    expect(rmvbArgs).toContain('passthrough');
    expect(rmvbArgs).toContain('scale=trunc(iw/2)*2:trunc(ih/2)*2');
    expect(rmvbArgs).toContain('-c:a:0');
    expect(rmvbArgs).toContain('aac');
    expect(rmvbArgs).toContain('-b:a:0');
    expect(rmvbArgs).toContain('128k');
    expect(rmvbArgs).toContain('-ar:a:0');
    expect(rmvbArgs).toContain('48000');

    // Mixed tracks: cook transcodes to aac while mp3 stays stream-copied
    const mixedArgs = buildFfmpegRemuxArgs(
      {
        ...rmvbItem,
        probe: {
          ...rmvbItem.probe,
          audioStreams: [
            rmvbItem.probe.audioStreams[0]!,
            {
              index: 2,
              streamOrder: 1,
              codecName: 'mp3',
              language: asIso639_2Code('spa'),
              channels: 2,
              sampleRateHz: 48_000,
              isDefault: false
            }
          ]
        },
        trackSelection: {
          ...rmvbItem.trackSelection,
          audioTracks: [
            { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: true },
            { streamOrder: 1, include: true, language: asIso639_2Code('spa'), isDefault: false }
          ]
        }
      },
      '/input/mixed.tmp.mkv',
      []
    );
    expect(mixedArgs[mixedArgs.indexOf('-c:a:0') + 1]).toBe('aac');
    expect(mixedArgs[mixedArgs.indexOf('-c:a:1') + 1]).toBe('copy');

    // Explicit AudioOutputCodec ('flac') + peak normalization on rv40 + atrac3
    const explicitArgs = buildFfmpegRemuxArgs(
      {
        ...rmvbItem,
        probe: {
          ...rmvbItem.probe,
          audioStreams: [
            {
              ...rmvbItem.probe.audioStreams[0]!,
              codecName: 'atrac3',
              sampleRateHz: 44_100
            }
          ],
          audioAnalysis: [
            {
              streamOrder: 0,
              meanVolumeDb: -18,
              maxVolumeDb: -6,
              suggestion: 'peak-gain',
              recommendedGainDb: 5
            }
          ]
        },
        trackSelection: {
          ...rmvbItem.trackSelection,
          audioNormalization: { mode: 'peak', codec: 'flac', downmixStereo: false }
        }
      },
      '/input/explicit.tmp.mkv',
      []
    );
    expect(explicitArgs).toContain('libx264');
    expect(explicitArgs[explicitArgs.indexOf('-c:a:0') + 1]).toBe('flac');
    expect(explicitArgs).not.toContain('-ar:a:0');

    // External subtitle codec mapping: .srt/.vtt/standalone .sub -> srt; .ass/.ssa/VobSub .sub -> copy
    const extSubs: ExternalSubtitleFile[] = [
      {
        path: '/in/Ep.spa.srt',
        relativePath: 'Ep.spa.srt',
        extension: '.srt',
        language: asIso639_2Code('spa'),
        isForced: false,
        isHearingImpaired: false,
        isLanguageAmbiguous: false
      },
      {
        path: '/in/Ep.eng.vtt',
        relativePath: 'Ep.eng.vtt',
        extension: '.vtt',
        language: asIso639_2Code('eng'),
        isForced: false,
        isHearingImpaired: false,
        isLanguageAmbiguous: false
      },
      {
        path: '/in/Ep.por.sub',
        relativePath: 'Ep.por.sub',
        extension: '.sub',
        language: asIso639_2Code('por'),
        isForced: false,
        isHearingImpaired: false,
        isLanguageAmbiguous: false
      },
      {
        path: '/in/Ep.jpn.ass',
        relativePath: 'Ep.jpn.ass',
        extension: '.ass',
        language: asIso639_2Code('jpn'),
        isForced: false,
        isHearingImpaired: false,
        isLanguageAmbiguous: false
      },
      {
        path: '/in/Ep.fra.sub',
        relativePath: 'Ep.fra.sub',
        extension: '.sub',
        idxPairPath: '/in/Ep.fra.idx',
        language: asIso639_2Code('fra'),
        isForced: false,
        isHearingImpaired: false,
        isLanguageAmbiguous: false
      }
    ];
    const subCodecArgs = buildFfmpegRemuxArgs(
      {
        ...rmvbItem,
        probe: {
          ...rmvbItem.probe,
          videoStreams: [{ index: 0, codecName: 'h264', width: 1920, height: 1080 }],
          audioStreams: [
            {
              index: 1,
              streamOrder: 0,
              codecName: 'aac',
              language: asIso639_2Code('eng'),
              channels: 2,
              isDefault: true
            }
          ]
        }
      },
      '/input/subs.tmp.mkv',
      extSubs.map((sub) => ({ sub, inputPath: sub.idxPairPath ?? sub.path }))
    );
    expect(subCodecArgs[subCodecArgs.indexOf('-c:s:0') + 1]).toBe('srt');
    expect(subCodecArgs[subCodecArgs.indexOf('-c:s:1') + 1]).toBe('srt');
    expect(subCodecArgs[subCodecArgs.indexOf('-c:s:2') + 1]).toBe('srt');
    expect(subCodecArgs[subCodecArgs.indexOf('-c:s:3') + 1]).toBe('copy');
    expect(subCodecArgs[subCodecArgs.indexOf('-c:s:4') + 1]).toBe('copy');
  });
});
