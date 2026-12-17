import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

class FakeChildProcess extends EventEmitter {
  public readonly stdout = new EventEmitter();
  public readonly stderr = new EventEmitter();
  public readonly kill = vi.fn((_signal?: NodeJS.Signals | number) => true);
}

const spawnQueue: FakeChildProcess[] = [];
const statMock = vi.fn<() => Promise<{ size: number; mtimeMs: number }>>();

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => {
    const child = spawnQueue.shift() ?? new FakeChildProcess();
    return child;
  })
}));

vi.mock('node:fs/promises', () => ({
  default: {
    stat: statMock
  }
}));

const { analyzeAudioVolume, runFfmpegRemux } =
  await import('../../src/server/services/media/ffmpegRunner.ts');

describe('ffmpegRunner stall watchdog', () => {
  afterEach(() => {
    spawnQueue.length = 0;
    statMock.mockReset();
  });

  it('kills a stalled ffmpeg process and rejects when no output arrives within stallTimeoutMs', async () => {
    const child = new FakeChildProcess();
    spawnQueue.push(child);
    const tracked: unknown[] = [];

    await expect(
      analyzeAudioVolume(
        '/data/input/Supergirl.2026.mp4',
        0,
        120,
        () => undefined,
        (c) => tracked.push(c),
        40
      )
    ).rejects.toThrow('ffmpeg stalled with no output for 40ms');

    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(tracked).toEqual([child, null]);
  });

  it('resets the stall watchdog when progress output arrives and resolves on exit code 0', async () => {
    const child = new FakeChildProcess();
    spawnQueue.push(child);

    const promise = analyzeAudioVolume(
      '/data/input/Movie.mkv',
      0,
      100,
      () => undefined,
      undefined,
      60
    );

    setTimeout(() => {
      child.stdout.emit('data', Buffer.from('out_time_us=50000000\n'));
    }, 30);

    setTimeout(() => {
      child.stderr.emit('data', Buffer.from('mean_volume: -18.5 dB\nmax_volume: -1.2 dB\n'));
      child.emit('close', 0);
    }, 65);

    const result = await promise;
    expect(result).toMatchObject({
      streamOrder: 0,
      meanVolumeDb: -18.5,
      maxVolumeDb: -1.2
    });
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('extends runFfmpegRemux when outputPath size or mtimeMs advances without stdout/stderr', async () => {
    const child = new FakeChildProcess();
    spawnQueue.push(child);

    let callCount = 0;
    statMock.mockImplementation(async () => {
      callCount += 1;
      return { size: 1000 + callCount * 512, mtimeMs: 10_000 + callCount * 100 };
    });

    const promise = runFfmpegRemux(
      ['-i', '/data/in.mkv', '/data/out.tmp.mkv'],
      5400,
      () => undefined,
      undefined,
      { outputPath: '/data/out.tmp.mkv', stallTimeoutMs: 35 }
    );

    setTimeout(() => {
      child.emit('close', 0);
    }, 115);

    await expect(promise).resolves.toBeUndefined();
    expect(statMock).toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('kills runFfmpegRemux on the second consecutive silent timeout when outputPath stops changing', async () => {
    const child = new FakeChildProcess();
    spawnQueue.push(child);
    statMock.mockResolvedValue({ size: 2048, mtimeMs: 5000 });

    await expect(
      runFfmpegRemux(
        ['-i', '/data/in.mkv', '/data/out.tmp.mkv'],
        5400,
        () => undefined,
        undefined,
        { outputPath: '/data/out.tmp.mkv', stallTimeoutMs: 35 }
      )
    ).rejects.toThrow('ffmpeg stalled with no output for 35ms');

    expect(statMock).toHaveBeenCalledTimes(2);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('kills runFfmpegRemux immediately when fs.stat fails (ENOENT)', async () => {
    const child = new FakeChildProcess();
    spawnQueue.push(child);
    statMock.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

    await expect(
      runFfmpegRemux(
        ['-i', '/data/in.mkv', '/data/missing.tmp.mkv'],
        5400,
        () => undefined,
        undefined,
        { outputPath: '/data/missing.tmp.mkv', stallTimeoutMs: 35 }
      )
    ).rejects.toThrow('ffmpeg stalled with no output for 35ms');

    expect(statMock).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('ignores an in-flight fs.stat that resolves after the process has settled', async () => {
    const child = new FakeChildProcess();
    spawnQueue.push(child);

    let resolveStat!: (value: { size: number; mtimeMs: number }) => void;
    statMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStat = resolve;
        })
    );

    const promise = runFfmpegRemux(
      ['-i', '/data/in.mkv', '/data/out.tmp.mkv'],
      5400,
      () => undefined,
      undefined,
      { outputPath: '/data/out.tmp.mkv', stallTimeoutMs: 30 }
    );

    await new Promise((r) => setTimeout(r, 45));
    child.emit('close', 0);
    await expect(promise).resolves.toBeUndefined();

    resolveStat({ size: 1024, mtimeMs: 1000 });
    await new Promise((r) => setTimeout(r, 15));
    expect(child.kill).not.toHaveBeenCalled();
  });
});
