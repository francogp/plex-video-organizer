import { describe, expect, it } from 'vite-plus/test';

import { PAL_TO_NTSC_SCALE, SUBTITLE_SYNC_COARSE_STEP_MS } from '../../src/domain/constants.ts';
import {
  binarizeVocalEnvelope,
  computeDialogueWindowStarts,
  evaluateSubtitleSyncAgainstReference,
  getMinWindowCorrForReport,
  isSubtitleSyncReportBlocking,
  parseAssDialogCues,
  parseFramecrcPgs,
  parseSrtDialogCues,
  rewriteSrtWithSyncReport,
  selectActiveSpanishSubtitle
} from '../../src/domain/subtitleSync.ts';
import {
  asIso639_2Code,
  type ExternalSubtitleFile,
  type SubtitleCue
} from '../../src/domain/types.ts';

function buildDialogueCues(count: number, startOffsetSec = 15, scale = 1): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  let cursor = startOffsetSec;
  for (let i = 0; i < count; i++) {
    const gap = 4 + ((i * 7 + (i % 5) * 3) % 19);
    const dur = 1.4 + ((i * 3) % 5) * 0.4;
    const startSec = cursor * scale;
    cues.push({
      startSec,
      endSec: startSec + dur * scale,
      text: `Line ${String(i + 1)}`
    });
    cursor += dur + gap;
  }
  return cues;
}

function formatSec(sec: number): string {
  const safe = Math.max(0, sec);
  const totalMs = Math.round(safe * 1000);
  const hours = Math.floor(totalMs / 3_600_000);
  const mins = Math.floor((totalMs % 3_600_000) / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function formatSrtFromCues(cues: readonly SubtitleCue[]): string {
  return cues
    .map(
      (cue, idx) =>
        `${String(idx + 1)}\n${formatSec(cue.startSec)} --> ${formatSec(cue.endSec)}\n${cue.text}`
    )
    .join('\n\n');
}

describe('parseSrtDialogCues', () => {
  it('parses BOM/CRLF SRT, strips HTML/ASS tags, and filters fansub credits', () => {
    const raw = [
      '\uFEFF1',
      '00:00:10,000 --> 00:00:12,500',
      '<i>Hola</i> {\\an8}mundo',
      '',
      '2',
      '00:00:14.000 --> 00:00:16.000',
      'Subtítulos por OpenSubtitles.org',
      '',
      '3',
      '00:00:20,000 --> 00:00:23,000',
      'Segundo diálogo real'
    ].join('\r\n');

    const cues = parseSrtDialogCues(raw);
    expect(cues).toHaveLength(2);
    expect(cues[0]).toEqual({ startSec: 10, endSec: 12.5, text: 'Hola mundo' });
    expect(cues[1]).toEqual({ startSec: 20, endSec: 23, text: 'Segundo diálogo real' });
  });
});

describe('parseFramecrcPgs', () => {
  it('parses framecrc display and clear packets and clamps cue durations to [0.1, 10]s', () => {
    const raw = [
      '#tb 0: 1/1000',
      '0, 10000, 10000, 0, 2400, 0x11111111',
      '0, 12500, 12500, 0, 24, 0x00000000',
      '0, 30000, 30000, 0, 1800, 0x22222222',
      '0, 60000, 60000, 0, 20, 0x00000000'
    ].join('\n');

    const cues = parseFramecrcPgs(raw);
    expect(cues).toHaveLength(2);
    expect(cues[0]?.startSec).toBe(10);
    expect(cues[0]?.endSec).toBe(12.5);
    expect(cues[1]?.startSec).toBe(30);
    expect(cues[1]?.endSec).toBe(40);
  });
});

describe('binarizeVocalEnvelope & buildBinarySpeechSignal', () => {
  it('binarizes RMS energy above the 60th percentile', () => {
    const samples = new Float32Array([0, 0.1, 0.2, 0.4, 0.8, 1.0]);
    const binary = binarizeVocalEnvelope(samples, 10, 100);
    expect(Array.from(binary)).toEqual([0, 0, 0, 0, 1, 1]);
  });

  it('computes 5 dialogue window starts across a feature duration', () => {
    const cues = buildDialogueCues(200, 30);
    const starts = computeDialogueWindowStarts(cues, 5400);
    expect(starts).toHaveLength(5);
    expect(starts[0]).toBe(30);
    expect(starts[4]).toBeGreaterThan(2500);
  });
});

describe('evaluateSubtitleSyncAgainstReference & rewriteSrtWithSyncReport', () => {
  it('classifies aligned cues as OK', () => {
    const refCues = buildDialogueCues(240, 20);
    const report = evaluateSubtitleSyncAgainstReference(refCues, refCues, {
      durationSeconds: 3800,
      referenceSource: 'embedded_text',
      checkedAt: '2026-12-13T00:00:00Z'
    });

    expect(report.classification).toBe('OK');
    expect(report.scaleFactor).toBe(1);
    expect(report.confidencePercent).toBeGreaterThanOrEqual(90);
    expect(isSubtitleSyncReportBlocking(report)).toBe(false);
  });

  it('detects CONSTANT_OFFSET and rewrites SRT timestamps clamped >= 0', () => {
    const refCues = buildDialogueCues(240, 25);
    const spaCues = refCues.map((cue) => ({
      startSec: cue.startSec - 4.5,
      endSec: cue.endSec - 4.5,
      text: cue.text
    }));

    const report = evaluateSubtitleSyncAgainstReference(spaCues, refCues, {
      durationSeconds: 3800,
      referenceSource: 'embedded_pgs',
      checkedAt: '2026-12-13T00:00:00Z'
    });

    expect(report.classification).toBe('CONSTANT_OFFSET');
    expect(report.offsetSec).toBeCloseTo(4.5, 1);

    const rawSrt = '1\n00:00:20,500 --> 00:00:22,900\nHola\n';
    const rewritten = rewriteSrtWithSyncReport(rawSrt, report);
    expect(rewritten).toContain('00:00:25,000 --> 00:00:27,400');
  });

  it(
    'pre-scales spaCues so >93 min PAL->NTSC drift stays within MAX_LAG_SEC',
    { timeout: 15000 },
    () => {
      const durationSeconds = 6600;
      const refCues = buildDialogueCues(420, 20, 1);
      const spaCues = buildDialogueCues(420, 20, 1 / PAL_TO_NTSC_SCALE);

      const report = evaluateSubtitleSyncAgainstReference(spaCues, refCues, {
        durationSeconds,
        referenceSource: 'embedded_text',
        checkedAt: '2026-12-13T00:00:00Z'
      });

      expect(['LINEAR_SYNC', 'OK']).toContain(report.classification);
      expect(report.scaleFactor).toBeCloseTo(PAL_TO_NTSC_SCALE, 3);
      expect(report.confidencePercent).toBeGreaterThanOrEqual(80);
    }
  );

  it(
    'detects PIECEWISE_SYNC when an act break shifts only the second half',
    { timeout: 15000 },
    () => {
      const refCues = buildDialogueCues(240, 20);
      const spaCues = refCues.map((cue) => ({
        startSec: cue.startSec > 1800 ? cue.startSec - 12 : cue.startSec,
        endSec: (cue.startSec > 1800 ? cue.startSec - 12 : cue.startSec) + 2.4,
        text: cue.text
      }));

      const report = evaluateSubtitleSyncAgainstReference(spaCues, refCues, {
        durationSeconds: 3800,
        referenceSource: 'embedded_text',
        checkedAt: '2026-12-13T00:00:00Z'
      });

      expect(report.classification).toBe('PIECEWISE_SYNC');
      expect(report.offsetSec).toBeCloseTo(0, 1);
      const rewritten = rewriteSrtWithSyncReport(
        '1\n00:45:00,000 --> 00:45:02,000\nAct 2\n',
        report
      );
      expect(rewritten).toContain('00:45:12,000 --> 00:45:14,000');
    }
  );

  it('returns LOW_CONFIDENCE on < 2 cues, coverage mismatch, or binary audio cap at 80%', () => {
    const few = evaluateSubtitleSyncAgainstReference(
      [{ startSec: 10, endSec: 12, text: 'Uno' }],
      buildDialogueCues(50, 10),
      { durationSeconds: 2000, referenceSource: 'embedded_text' }
    );
    expect(few.classification).toBe('LOW_CONFIDENCE');

    const refCues = buildDialogueCues(200, 20);
    const rmsSamples = new Float32Array(3200 * 10);
    for (const cue of refCues) {
      const startBin = Math.floor(cue.startSec * 10);
      const endBin = Math.floor(cue.endSec * 10);
      for (let b = startBin; b <= endBin && b < rmsSamples.length; b++) {
        rmsSamples[b] = 0.8;
      }
    }
    const refBinary = binarizeVocalEnvelope(rmsSamples, 10, SUBTITLE_SYNC_COARSE_STEP_MS);
    const audioReport = evaluateSubtitleSyncAgainstReference(refCues, refBinary, {
      durationSeconds: 3200,
      referenceSource: 'direct_audio_fc'
    });
    expect(audioReport.classification).toBe('OK');
    expect(audioReport.confidencePercent).toBeLessThanOrEqual(80);
  });

  it('handles opening recap mismatch where reference starts at 7s and target starts at 178s (Spartacus s00e01)', () => {
    const recapCues: SubtitleCue[] = [
      { startSec: 7, endSec: 12, text: 'Previously on Spartacus...' },
      { startSec: 25, endSec: 32, text: 'Recap line two' },
      { startSec: 55, endSec: 64, text: 'Recap line three' }
    ];
    const mainBodyCues = buildDialogueCues(240, 178);
    const refCues = [...recapCues, ...mainBodyCues];
    const spaCues = mainBodyCues;

    const report = evaluateSubtitleSyncAgainstReference(spaCues, refCues, {
      durationSeconds: 3600,
      referenceSource: 'embedded_text'
    });
    expect(report.classification).toBe('OK');
    expect(report.confidencePercent).toBeGreaterThanOrEqual(75);
  });

  it(
    'never classifies as OK when boundary window w0 is misaligned by -109s while w1..w4 are aligned',
    { timeout: 15000 },
    () => {
      const durationSeconds = 4000;
      const refCues = buildDialogueCues(260, 40, 1);
      const spaCues = refCues.map((c) => {
        const shift = c.startSec < 400 ? 109 : 0;
        return {
          startSec: Math.max(0, c.startSec + shift),
          endSec: Math.max(0.5, c.endSec + shift),
          text: c.text
        };
      });

      const report = evaluateSubtitleSyncAgainstReference(spaCues, refCues, {
        durationSeconds,
        referenceSource: 'embedded_text'
      });
      expect(report.classification).not.toBe('OK');
    }
  );

  function assertConvergesInOnePass(spaCues: readonly SubtitleCue[]): void {
    const durationSeconds = 4000;
    const refCues = buildDialogueCues(260, 40, 1);
    const pass1 = evaluateSubtitleSyncAgainstReference(spaCues, refCues, {
      durationSeconds,
      referenceSource: 'embedded_text'
    });
    expect(['CONSTANT_OFFSET', 'LINEAR_SYNC', 'PIECEWISE_SYNC']).toContain(pass1.classification);
    const repairedSrt = rewriteSrtWithSyncReport(formatSrtFromCues(spaCues), pass1);
    const repairedCues = parseSrtDialogCues(repairedSrt);

    const check1 = evaluateSubtitleSyncAgainstReference(repairedCues, refCues, {
      durationSeconds,
      referenceSource: 'embedded_text'
    });
    expect(check1.classification).toBe('OK');
    expect(Math.abs(check1.offsetSec)).toBeLessThanOrEqual(0.35);

    const check2 = evaluateSubtitleSyncAgainstReference(repairedCues, refCues, {
      durationSeconds,
      referenceSource: 'embedded_text'
    });
    expect(check2.classification).toBe('OK');
  }

  it('converges to OK on 1st Repair pass for positive CONSTANT_OFFSET', { timeout: 15000 }, () => {
    const refCues = buildDialogueCues(260, 40, 1);
    assertConvergesInOnePass(
      refCues.map((c) => ({ startSec: c.startSec + 12.5, endSec: c.endSec + 12.5, text: c.text }))
    );
  });

  it('converges to OK on 1st Repair pass for negative CONSTANT_OFFSET', { timeout: 15000 }, () => {
    const refCues = buildDialogueCues(260, 40, 1);
    assertConvergesInOnePass(
      refCues.map((c) => ({
        startSec: Math.max(0, c.startSec - 15),
        endSec: Math.max(0.5, c.endSec - 15),
        text: c.text
      }))
    );
  });

  it(
    'converges to OK on 1st Repair pass for LINEAR_SYNC PAL->NTSC + offset',
    { timeout: 15000 },
    () => {
      assertConvergesInOnePass(
        buildDialogueCues(260, 40, 1 / PAL_TO_NTSC_SCALE).map((c) => ({
          startSec: c.startSec + 3,
          endSec: c.endSec + 3,
          text: c.text
        }))
      );
    }
  );

  it('converges to OK on 1st Repair pass for PIECEWISE_SYNC act break', { timeout: 15000 }, () => {
    const refCues = buildDialogueCues(260, 40, 1);
    assertConvergesInOnePass(
      refCues.map((c) => ({
        startSec: c.startSec > 2100 ? c.startSec - 18 : c.startSec,
        endSec: (c.startSec > 2100 ? c.startSec - 18 : c.startSec) + 2.2,
        text: c.text
      }))
    );
  });

  it(
    'converges to OK on 1st Repair pass for asymmetric multi-segment PIECEWISE_SYNC',
    { timeout: 15000 },
    () => {
      const refCues = buildDialogueCues(260, 40, 1);
      assertConvergesInOnePass(
        refCues.map((c) => {
          const shift = c.startSec < 600 ? 90 : c.startSec < 1300 ? -16 : 0;
          return {
            startSec: Math.max(0, c.startSec + shift),
            endSec: Math.max(0.5, c.endSec + shift),
            text: c.text
          };
        })
      );
    }
  );
});

describe('isSubtitleSyncReportBlocking & selectActiveSpanishSubtitle', () => {
  it('enforces fail-closed blocking and excludes forced .spa.srt files', () => {
    expect(isSubtitleSyncReportBlocking(undefined)).toBe(true);

    const subs: ExternalSubtitleFile[] = [
      {
        path: '/input/Movie.spa.forced.srt',
        relativePath: 'Movie.spa.forced.srt',
        extension: '.srt',
        language: asIso639_2Code('spa'),
        isForced: true,
        isHearingImpaired: false,
        isLanguageAmbiguous: false
      },
      {
        path: '/input/Movie.spa.srt',
        relativePath: 'Movie.spa.srt',
        extension: '.srt',
        language: asIso639_2Code('spa'),
        isForced: false,
        isHearingImpaired: false,
        isLanguageAmbiguous: false
      },
      {
        path: '/config/subtitles/item-1.spa.srt',
        relativePath: 'item-1.spa.srt',
        extension: '.srt',
        language: asIso639_2Code('spa'),
        isForced: false,
        isHearingImpaired: false,
        isLanguageAmbiguous: false
      }
    ];

    const selected = selectActiveSpanishSubtitle(subs, '/config/subtitles/');
    expect(selected?.path).toBe('/config/subtitles/item-1.spa.srt');
    expect(selectActiveSpanishSubtitle([subs[0]!])).toBeUndefined();
  });

  it('blocks when referenceSource is none until manualVerified is true, and blocks on empty SRT', () => {
    const validUnverified = evaluateSubtitleSyncAgainstReference(buildDialogueCues(10, 10), [], {
      durationSeconds: 1400,
      referenceSource: 'none'
    });
    expect(validUnverified.referenceSource).toBe('none');
    expect(typeof validUnverified.firstVoiceSubSec).toBe('number');
    expect(isSubtitleSyncReportBlocking(validUnverified)).toBe(true);
    expect(isSubtitleSyncReportBlocking({ ...validUnverified, manualVerified: true })).toBe(false);

    const invalidEmpty = evaluateSubtitleSyncAgainstReference([], [], {
      durationSeconds: 1400,
      referenceSource: 'none'
    });
    expect(invalidEmpty.firstVoiceSubSec).toBeUndefined();
    expect(isSubtitleSyncReportBlocking(invalidEmpty)).toBe(true);
  });

  it('keeps OK when trailing post-reference credit/dedication cues appear 149s after last reference dialogue (John Carter regression)', () => {
    const refCues = buildDialogueCues(480, 35);
    const lastRefEnd = refCues[refCues.length - 1]!.endSec;
    const spaCuesWithPostCredits: SubtitleCue[] = [
      ...refCues,
      { startSec: lastRefEnd + 8, endSec: lastRefEnd + 11, text: 'JOHN CARTER DE MARTE' },
      {
        startSec: lastRefEnd + 146,
        endSec: lastRefEnd + 149,
        text: 'DEDICADO A LA MEMORIA DE STEVE JOBS'
      }
    ];

    const report = evaluateSubtitleSyncAgainstReference(spaCuesWithPostCredits, refCues, {
      durationSeconds: lastRefEnd + 550,
      referenceSource: 'embedded_pgs',
      checkedAt: '2026-12-15T00:00:00Z'
    });

    expect(report.classification).toBe('OK');
    expect(Math.abs(report.offsetSec)).toBeLessThanOrEqual(0.35);
  });

  it('binarizes local 180s blocks independently with global noise floor in local mode', () => {
    // 1200s at 10Hz = 12000 samples: first 600s has loud 1.0 bursts, 600..900s has quiet 0.1 bursts, 900..1200s is 0 silence.
    const samples = new Float32Array(12000);
    for (let i = 0; i < 6000; i++) {
      samples[i] = i % 50 < 20 ? 1.0 : 0.05;
    }
    for (let i = 6000; i < 9000; i++) {
      samples[i] = i % 50 < 20 ? 0.15 : 0.01;
    }
    const binary = binarizeVocalEnvelope(samples, 10, 100, 'local');

    const activeFirstHalf = binary.slice(0, 6000).filter((v) => v === 1).length;
    const activeQuietDialogue = binary.slice(6000, 9000).filter((v) => v === 1).length;
    const activeSilence = binary.slice(9000).filter((v) => v === 1).length;

    expect(activeFirstHalf).toBeGreaterThan(500);
    expect(activeQuietDialogue).toBeGreaterThan(200);
    expect(activeSilence).toBe(0);
  });

  it(
    'accepts stereo 2.0 audio with moderate correlation (>=0.30) only when lags are geometrically consistent',
    { timeout: 15000 },
    () => {
      const refCues = buildDialogueCues(240, 20);
      const refSignal = new Uint8Array(Math.ceil(3800 * 10));
      for (const cue of refCues) {
        const startBin = Math.floor(cue.startSec * 10);
        const endBin = Math.floor(cue.endSec * 10);
        for (let b = startBin; b <= endBin && b < refSignal.length; b++) {
          refSignal[b] = 1;
        }
      }
      // Inject deterministic background noise so meanCorr stays in stereo ~0.32-0.42 range (< 0.45).
      for (let b = 0; b < refSignal.length; b++) {
        if (refSignal[b] === 0 && b % 2 === 0) {
          refSignal[b] = 1;
        }
      }

      const reportStereo = evaluateSubtitleSyncAgainstReference(refCues, refSignal, {
        durationSeconds: 3800,
        referenceSource: 'direct_audio_fc',
        sampleStepMs: SUBTITLE_SYNC_COARSE_STEP_MS,
        isStereoAudio: true,
        checkedAt: '2026-12-15T00:00:00Z'
      });

      expect(reportStereo.classification).toBe('OK');
      expect(reportStereo.meanCorr).toBeGreaterThanOrEqual(0.3);
      expect(reportStereo.meanCorr).toBeLessThan(0.45);

      // Four high-correlation windows with incoherent section lags (-120s, +85s, -40s, +140s) must stay LOW_CONFIDENCE.
      const incoherentCues = refCues.map((c) => {
        const shift =
          c.startSec < 700 ? -120 : c.startSec < 1400 ? 85 : c.startSec < 2200 ? -40 : 140;
        return {
          startSec: Math.max(0, c.startSec - shift),
          endSec: Math.max(0.5, c.endSec - shift),
          text: c.text
        };
      });
      const reportMismatch = evaluateSubtitleSyncAgainstReference(incoherentCues, refSignal, {
        durationSeconds: 3800,
        referenceSource: 'direct_audio_fc',
        sampleStepMs: SUBTITLE_SYNC_COARSE_STEP_MS,
        isStereoAudio: true,
        checkedAt: '2026-12-15T00:00:00Z'
      });

      expect(reportMismatch.classification).toBe('LOW_CONFIDENCE');
    }
  );

  it(
    'keeps scaleFactor=1 when scaled FPS candidate stays below anchorCorr on noisy 2.0 stereo audio',
    { timeout: 15000 },
    () => {
      const cues = buildDialogueCues(250, 20);
      // Noisy 2.0 signal where random noise overlaps slightly better under 25/23.976 but never reaches anchorCorr (0.32).
      const noisySignal = new Uint8Array(40_000);
      for (let i = 0; i < noisySignal.length; i++) {
        noisySignal[i] = i % 7 === 0 ? 1 : 0;
      }

      const report = evaluateSubtitleSyncAgainstReference(cues, noisySignal, {
        durationSeconds: 3800,
        referenceSource: 'direct_audio_fc',
        sampleStepMs: SUBTITLE_SYNC_COARSE_STEP_MS,
        isStereoAudio: true,
        checkedAt: '2026-12-15T00:00:00Z'
      });

      expect(report.scaleFactor).toBe(1);
      expect(report.classification).toBe('LOW_CONFIDENCE');
    }
  );

  it(
    'classifies 2.0 stereo documentary as OK via 4-window consensus when music lowers r and w4_end hits credits',
    { timeout: 15000 },
    () => {
      const cues = buildDialogueCues(250, 20);
      const signal = new Uint8Array(40_000);
      for (let idx = 0; idx < cues.length; idx++) {
        const cue = cues[idx]!;
        if (idx % 3 !== 0 && cue.startSec <= 3200) {
          continue;
        }
        // First 80% of movie aligned near 0s, final 20% shifted/noisy like end credits, plus dense music noise
        const shift = cue.startSec > 3200 ? 115 : 0;
        const s = Math.floor((cue.startSec + shift) * 10);
        const e = Math.floor((cue.endSec + shift) * 10);
        for (let i = s; i <= e && i < signal.length; i++) {
          signal[i] = 1;
        }
      }
      // Inject periodic background music frames so meanCorr drops into 0.20..0.29 stereo range
      for (let i = 0; i < signal.length; i++) {
        if (signal[i] === 0 && i % 4 === 0) {
          signal[i] = 1;
        }
      }

      const report = evaluateSubtitleSyncAgainstReference(cues, signal, {
        durationSeconds: 3800,
        referenceSource: 'direct_audio_fc',
        sampleStepMs: SUBTITLE_SYNC_COARSE_STEP_MS,
        isStereoAudio: true,
        checkedAt: '2026-12-15T00:00:00Z'
      });

      expect(report.classification).toBe('OK');
      expect(report.meanCorr).toBeLessThan(0.3);
      expect(getMinWindowCorrForReport(report)).toBe(0.13);
    }
  );
});

describe('parseAssDialogCues', () => {
  it('filters non-dialogue styles, handles repeated headers from windowed extracts, preserves commas, and deduplicates pre-roll overlaps', () => {
    const rawAss = [
      '[Script Info]',
      'Title: Test',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:10.50,0:00:12.75,OP,,0,0,0,,{\\fad(100,100)}Opening lyric',
      'Dialogue: 0,0:00:15.00,0:00:17.50,Signs,,0,0,0,,Episode Title Sign',
      'Dialogue: 0,0:00:18.00,0:00:19.50,Karaoke,,0,0,0,,Karaoke line',
      'Dialogue: 0,0:00:20.00,0:00:22.50,Default,,0,0,0,,{TL note: test}Hello, world!\\NSecond\\hline',
      'Dialogue: 0,0:00:25.00,0:00:27.00,Default,,0,0,0,,Subtítulos por OpenSubtitles.org',
      '',
      '[Script Info]',
      'Title: Window 2',
      '[Events]',
      'Format: Start, End, Style, Text',
      'Dialogue: 0:00:20.00,0:00:22.50,Default,Hello, world!\\NSecond\\hline',
      'Dialogue: 0:01:00.10,0:01:02.60,Dialogue,Actual, spoken, line',
      'Dialogue: 0:01:05.00,0:01:07.00,ED Lyrics,Ending song'
    ].join('\r\n');

    const cues = parseAssDialogCues(rawAss);
    expect(cues).toEqual([
      { startSec: 20, endSec: 22.5, text: 'Hello, world! Second line' },
      { startSec: 60.1, endSec: 62.6, text: 'Actual, spoken, line' }
    ]);
  });
});

describe('embedded text tail consensus, jitter tolerance, and Tier 4 warning', () => {
  it(
    'rescues embedded_text w4_end low correlation as OK with reviewWarning when tail has cues',
    { timeout: 15000 },
    () => {
      const refCues = buildDialogueCues(250, 15);
      const tailThreshold = refCues[refCues.length - 1]!.startSec - 200;
      const spaCues = refCues.map((cue, idx) =>
        cue.startSec > tailThreshold
          ? {
              startSec: cue.startSec + (idx % 2 === 0 ? 45 : -60),
              endSec: cue.endSec + (idx % 2 === 0 ? 45 : -60),
              text: cue.text
            }
          : cue
      );

      const report = evaluateSubtitleSyncAgainstReference(spaCues, refCues, {
        durationSeconds: refCues[refCues.length - 1]!.endSec + 10,
        referenceSource: 'embedded_text',
        checkedAt: '2027-01-01T00:00:00Z'
      });

      expect(report.classification).toBe('OK');
      expect(report.reviewWarning).toBeTruthy();
      expect(isSubtitleSyncReportBlocking(report)).toBe(false);
    }
  );

  it(
    'rescues embedded_text w4_end with no cues (empty credits) as clean OK without reviewWarning',
    { timeout: 15000 },
    () => {
      const refCues = buildDialogueCues(250, 15);
      const lastCueEnd = refCues[refCues.length - 1]!.endSec;
      const report = evaluateSubtitleSyncAgainstReference(refCues, refCues, {
        durationSeconds: lastCueEnd + 400,
        referenceSource: 'embedded_text',
        checkedAt: '2027-01-01T00:00:00Z'
      });

      expect(report.classification).toBe('OK');
      expect(report.reviewWarning).toBeUndefined();
    }
  );

  it(
    'rescues embedded_text isolated w4_end spike (PIECEWISE_SYNC) as OK with reviewWarning',
    { timeout: 15000 },
    () => {
      const refCues = buildDialogueCues(250, 15);
      const tailThreshold = refCues[refCues.length - 1]!.startSec - 200;
      const spaCues = refCues.map((cue) =>
        cue.startSec > tailThreshold
          ? { startSec: cue.startSec + 102, endSec: cue.endSec + 102, text: cue.text }
          : cue
      );

      const report = evaluateSubtitleSyncAgainstReference(spaCues, refCues, {
        durationSeconds: refCues[refCues.length - 1]!.endSec + 120,
        referenceSource: 'embedded_text',
        checkedAt: '2027-01-01T00:00:00Z'
      });

      expect(report.classification).toBe('OK');
      expect(report.reviewWarning).toBeTruthy();
    }
  );

  it(
    'classifies human subtitle jitter (<= 0.55s per window, drift <= 0.45s, median <= 0.35s) as OK',
    { timeout: 15000 },
    () => {
      const refCues = buildDialogueCues(250, 15);
      const totalSpan = refCues[refCues.length - 1]!.startSec;
      const shifts = [0.12, -0.3, 0.44, -0.16, 0.5];
      const spaCues = refCues.map((cue) => {
        const frac = Math.min(0.99, Math.max(0, cue.startSec / totalSpan));
        const bucket = Math.min(4, Math.floor(frac * 5));
        const s = shifts[bucket] ?? 0;
        return {
          startSec: Math.max(0, cue.startSec + s),
          endSec: Math.max(0.2, cue.endSec + s),
          text: cue.text
        };
      });

      const report = evaluateSubtitleSyncAgainstReference(spaCues, refCues, {
        durationSeconds: totalSpan + 10,
        referenceSource: 'embedded_text',
        checkedAt: '2027-01-01T00:00:00Z'
      });

      expect(report.classification).toBe('OK');
      expect(report.reviewWarning).toBeUndefined();
    }
  );

  it('always attaches reviewWarning for external_eng_fallback reports including low-confidence early returns', () => {
    const refCues = buildDialogueCues(20, 15);
    const reportEarly = evaluateSubtitleSyncAgainstReference(refCues.slice(0, 1), refCues, {
      durationSeconds: 1000,
      referenceSource: 'external_eng_fallback',
      checkedAt: '2027-01-01T00:00:00Z'
    });
    expect(reportEarly.classification).toBe('LOW_CONFIDENCE');
    expect(reportEarly.reviewWarning).toContain('.eng.srt');

    const reportOk = evaluateSubtitleSyncAgainstReference(refCues, refCues, {
      durationSeconds: refCues[refCues.length - 1]!.endSec + 10,
      referenceSource: 'external_eng_fallback',
      checkedAt: '2027-01-01T00:00:00Z'
    });
    expect(reportOk.classification).toBe('OK');
    expect(reportOk.reviewWarning).toContain('.eng.srt');
  });
});
