import { describe, expect, it } from 'vite-plus/test';

import {
  areAllVisibleRowsSelected,
  executeTableQuery
} from '../../src/client/components/table/tableQueryCore.ts';
import type { TableWorkerRowInput } from '../../src/client/components/table/tableTypes.ts';

describe('tableQueryCore', () => {
  const rows: TableWorkerRowInput[] = [
    {
      index: 0,
      searchText: 'arrival 2016',
      facetValues: { mediaKind: 'movie', category: 'movies', syncStatus: 'ok' },
      sortValues: { include: 1, title: 'Arrival', size: 1000 }
    },
    {
      index: 1,
      searchText: 'dune 2021',
      facetValues: { mediaKind: 'movie', category: 'movies', syncStatus: 'blocked' },
      sortValues: { include: 1, title: 'Dune', size: 2000 }
    },
    {
      index: 2,
      searchText: 'dark s01e01',
      facetValues: { mediaKind: 'tv', category: 'tv-shows', syncStatus: 'desync' },
      sortValues: { include: 0, title: 'Dark', size: 500 }
    }
  ];

  it('filters rows by syncStatus facet and aggregates facetCounts', () => {
    const blocked = executeTableQuery(rows, {
      requestId: 1,
      searchQuery: '',
      facetFilters: { syncStatus: 'blocked' },
      sortBy: null,
      sortDir: 'asc'
    });
    expect(Array.from(blocked.indices)).toEqual([1]);
    expect(blocked.facetCounts.syncStatus?.get('blocked')).toBe(1);
    expect(blocked.facetCounts.syncStatus?.get('ok')).toBe(1);
    expect(blocked.facetCounts.syncStatus?.get('desync')).toBe(1);

    const desync = executeTableQuery(rows, {
      requestId: 2,
      searchQuery: '',
      facetFilters: { syncStatus: 'desync' },
      sortBy: null,
      sortDir: 'asc'
    });
    expect(Array.from(desync.indices)).toEqual([2]);
  });

  it('combines search, facets, and descending numeric sort', () => {
    const res = executeTableQuery(rows, {
      requestId: 3,
      searchQuery: '20',
      facetFilters: { mediaKind: 'movie', syncStatus: 'all' },
      sortBy: 'size',
      sortDir: 'desc'
    });
    expect(Array.from(res.indices)).toEqual([1, 0]);
  });

  it('checks whether all visible rows are selected', () => {
    const items = [{ id: 'a' }, { id: 'b' }];
    expect(areAllVisibleRowsSelected([0, 1], items, new Set(['a', 'b']))).toBe(true);
    expect(areAllVisibleRowsSelected([0, 1], items, new Set(['a']))).toBe(false);
    expect(areAllVisibleRowsSelected([], items, new Set(['a']))).toBe(false);
  });
});
