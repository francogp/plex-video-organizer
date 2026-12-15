import { getWorkUnitKind } from '../../domain/eta.ts';
import type { EtaWorkType } from '../../domain/types.ts';

const BYTES_PER_MIB = 1024 * 1024;

export const ETA_WORK_TYPE_SHORT_LABELS: Readonly<Record<EtaWorkType, string>> = {
  loudnorm_p1: 'Pass 1',
  remux_video_transcode: 'Transcode',
  remux_loudnorm: 'Pass 2',
  remux_peak_gain: 'Peak',
  remux_copy: 'Copy',
  finalize_io: 'Move+Backup',
  scan_probe: 'Probe',
  scan_metadata: 'Metadata',
  scan_subtitles: 'Subtitles',
  scan_subtitle_sync: 'Sub Sync',
  volumedetect: 'Volumedetect',
  verifier_scan_fs: 'FS Scan',
  verifier_scan_probe: 'Verify Probe',
  verifier_fix: 'Verifier Fix'
};

/** Formats an ETA work-type throughput rate into human-readable units. */
export function formatEtaWorkRate(workType: EtaWorkType, rate: number | undefined): string {
  if (rate === undefined || !Number.isFinite(rate) || rate <= 0) {
    return '—';
  }
  const kind = getWorkUnitKind(workType);
  if (kind === 'bytes') {
    return `${(rate / BYTES_PER_MIB).toFixed(1)} MB/s`;
  }
  if (kind === 'entries') {
    return `${rate.toFixed(2)} items/s`;
  }
  return `${rate.toFixed(2)}x`;
}
