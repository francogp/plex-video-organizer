import { describe, expect, it, vi } from 'vite-plus/test';

import { asItemId } from '../../src/domain/types.ts';
import {
  JobProgressCoordinator,
  type JobProgressSnapshot
} from '../../src/server/services/jobProgressCoordinator.ts';

describe('JobProgressCoordinator', () => {
  it('tracks multiple registered groups, pulls getProgress fractions, and sanitizes invalid values', async () => {
    const snapshots: JobProgressSnapshot[] = [];
    const coord = new JobProgressCoordinator((snap) => snapshots.push(snap), 25);

    coord.registerGroup({
      groupId: 'meta',
      badgeKey: 'meta',
      label: 'Fetching metadata',
      totalItems: 4,
      weight: 0.25,
      active: true
    });
    coord.registerGroup({
      groupId: 'audio',
      badgeKey: 'audio',
      label: 'Analyzing audio',
      totalItems: 2,
      weight: 0.75,
      active: true
    });

    let audioFrac = 0.5;
    coord.startTask('audio', 'a1', {
      slot: 0,
      itemId: asItemId('i1'),
      fileName: 'Movie.mkv',
      canSkip: true,
      getProgress: () => audioFrac
    });
    coord.startTask('meta', 'm1', {
      slot: 1,
      fileName: 'Other.mkv',
      getProgress: () => Number.NaN
    });

    const snap1 = coord.getSnapshot();
    expect(snap1.activeGroups).toHaveLength(2);
    expect(snap1.activeGroups[0]?.badgeText).toBe('META');
    expect(snap1.activeGroups[1]?.percent).toBe(25);
    expect(snap1.overallPercent).toBe(19);
    expect(snap1.activeTasks.find((t) => t.fileName === 'Other.mkv')?.percent).toBe(0);

    audioFrac = 1.5; // Clamped to 1.0
    await new Promise((r) => setTimeout(r, 60));
    const snap2 = coord.getSnapshot();
    expect(snap2.activeGroups[1]?.percent).toBe(50);

    coord.failTask('meta', 'm1');
    expect(coord.getSnapshot().activeGroups[0]?.completedItems).toBe(1);

    coord.dispose();
    const countAfterDispose = snapshots.length;
    coord.finishTask('audio', 'a1');
    await new Promise((r) => setTimeout(r, 50));
    expect(snapshots).toHaveLength(countAfterDispose);
  });

  it('maintains monotonic Overall floor on cancelGroup and reaches 100% when remaining groups complete', () => {
    const coord = new JobProgressCoordinator(vi.fn(), 25);
    coord.registerGroup({
      groupId: 'meta',
      badgeKey: 'meta',
      label: 'Fetching metadata',
      totalItems: 2,
      weight: 0.5,
      active: true
    });
    coord.registerGroup({
      groupId: 'audio',
      badgeKey: 'audio',
      label: 'Analyzing audio',
      totalItems: 2,
      weight: 0.5,
      active: true
    });

    coord.updateGroupCount('meta', 2, 2);
    coord.completeGroup('meta');
    expect(coord.getSnapshot().overallPercent).toBe(50);

    coord.updateGroupCount('audio', 1, 2);
    expect(coord.getSnapshot().overallPercent).toBe(75);

    // Cancel audio mid-flight: floor must stay >= 75%, never drop
    coord.cancelGroup('audio');
    const afterCancel = coord.getSnapshot();
    expect(afterCancel.overallPercent).toBe(100);
    expect(afterCancel.activeGroups).toHaveLength(0);

    coord.dispose();
  });
});
