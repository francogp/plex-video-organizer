// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { defineComponent } from 'vue';

import type { TableWorkerRowInput } from '../../src/client/components/table/tableTypes.ts';
import { useTableWorker } from '../../src/client/components/table/useTableWorker.ts';

function makeRows(count: number): TableWorkerRowInput[] {
  return Array.from({ length: count }, (_, idx) => ({
    index: idx,
    searchText: `movie ${String(idx)}`,
    facetValues: {
      category: 'movies',
      mediaKind: 'movie',
      syncStatus: 'ok'
    },
    sortValues: {
      include: 1,
      title: `Movie ${String(idx).padStart(4, '0')}`,
      mediaKind: 'movie',
      category: 'movies',
      size: 1000 + idx
    }
  }));
}

function mountWorkerHarness() {
  let handle!: ReturnType<typeof useTableWorker>;
  const Harness = defineComponent({
    setup() {
      handle = useTableWorker();
      return () => null;
    }
  });
  const wrapper = mount(Harness);
  return { wrapper, handle };
}

class MockWorker {
  static instances: MockWorker[] = [];
  readonly posted: unknown[] = [];
  private listeners = new Map<string, ((event: MessageEvent) => void)[]>();

  constructor() {
    MockWorker.instances.push(this);
  }

  addEventListener(type: string, cb: (event: MessageEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  postMessage(message: unknown): void {
    this.posted.push(message);
  }

  emitResult(data: unknown): void {
    const cbs = this.listeners.get('message') ?? [];
    for (const cb of cbs) {
      cb({ data } as MessageEvent);
    }
  }

  terminate = vi.fn();
}

describe('useTableWorker', () => {
  afterEach(() => {
    MockWorker.instances = [];
    vi.unstubAllGlobals();
  });

  it('runs synchronously without instantiating Worker when rows < 200', () => {
    vi.stubGlobal('Worker', MockWorker);
    const { wrapper, handle } = mountWorkerHarness();

    handle.setRows(makeRows(50));
    handle.runQuery({ searchQuery: '', facetFilters: {}, sortBy: null, sortDir: 'asc' });

    expect(MockWorker.instances).toHaveLength(0);
    expect(handle.isQuerying.value).toBe(false);
    expect(handle.totalRows.value).toBe(50);
    expect(handle.filteredRows.value).toBe(50);
    expect(handle.filteredIndices.value).toHaveLength(50);

    wrapper.unmount();
  });

  it('lazily syncs SET_ROWS and posts flattened QUERY when rows >= 200, and ignores stale responses on shrink', () => {
    vi.stubGlobal('Worker', MockWorker);
    const { wrapper, handle } = mountWorkerHarness();

    handle.setRows(makeRows(220));
    expect(MockWorker.instances).toHaveLength(0);

    handle.runQuery({ searchQuery: '', facetFilters: {}, sortBy: null, sortDir: 'asc' });
    expect(MockWorker.instances).toHaveLength(1);
    const worker = MockWorker.instances[0]!;
    expect(handle.isQuerying.value).toBe(true);
    expect(worker.posted).toHaveLength(2);
    expect(worker.posted[0]).toMatchObject({ type: 'SET_ROWS' });
    expect(worker.posted[1]).toMatchObject({
      type: 'QUERY',
      requestId: 1,
      searchQuery: '',
      sortBy: null,
      sortDir: 'asc'
    });

    // Shrink below threshold while request 1 is still in flight
    handle.setRows(makeRows(10));
    handle.runQuery({ searchQuery: '', facetFilters: {}, sortBy: null, sortDir: 'asc' });
    expect(handle.isQuerying.value).toBe(false);
    expect(handle.filteredRows.value).toBe(10);

    // Late stale response for requestId 1 must be ignored
    worker.emitResult({
      requestId: 1,
      indices: new Uint32Array(220),
      totalRows: 220,
      filteredRows: 220,
      facetCounts: {}
    });
    expect(handle.filteredRows.value).toBe(10);
    expect(handle.isQuerying.value).toBe(false);

    wrapper.unmount();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });
});
