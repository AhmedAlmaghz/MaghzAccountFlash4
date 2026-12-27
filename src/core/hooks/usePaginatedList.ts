import { useState, useCallback, useEffect, useRef } from 'react';
import type { PageAggregates, PaginatedQueryResult } from '@/core/utils/pagination';

export type PaginatedFetchFn<T> = (page: number, pageSize: number) => Promise<PaginatedQueryResult<T>>;

export interface UsePaginatedListOptions {
  initialPage?: number;
  initialPageSize?: number;
  autoLoad?: boolean;
}

export function usePaginatedList<T>(
  fetchFn: PaginatedFetchFn<T>,
  deps: ReadonlyArray<unknown>,
  options: UsePaginatedListOptions = {}
) {
  const { initialPage = 1, initialPageSize = 25, autoLoad = true } = options;
  const [items, setItems] = useState<T[]>([]);
  const [total, setTotal] = useState(0);
  const [aggregates, setAggregates] = useState<PageAggregates>({});
  const [page, setPage] = useState(initialPage);
  const [pageSize, setPageSize] = useState(initialPageSize);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchFnRef = useRef(fetchFn);
  useEffect(() => { fetchFnRef.current = fetchFn; });

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  // Monotonic request id: a slow earlier response must never overwrite the
  // rows of a newer query (e.g. page 2 under the old filter landing after a
  // filter change already fetched page 1).
  const requestSeq = useRef(0);

  const loadPage = useCallback(async (targetPage: number) => {
    const seq = ++requestSeq.current;
    setIsLoading(true);
    setError(null);
    try {
      const result = await fetchFnRef.current(targetPage, pageSize);
      if (seq !== requestSeq.current) return;
      if (result.success && result.data) {
        setItems(result.data.items);
        setTotal(result.data.total);
        setAggregates(result.data.aggregates ?? {});
      } else {
        setItems([]);
        setTotal(0);
        setAggregates({});
        if (result.error) setError(result.error);
      }
    } catch (e) {
      if (seq !== requestSeq.current) return;
      setError(e instanceof Error ? e.message : String(e));
      setItems([]);
      setTotal(0);
      setAggregates({});
    } finally {
      if (seq === requestSeq.current) setIsLoading(false);
    }
  }, [pageSize]);

  const load = useCallback(() => loadPage(page), [loadPage, page]);

  // Filter/company identity. Before, a filter change kept the current page
  // offset — narrowing a list while on page 3 returned an empty page even
  // though matching rows existed. A deps change now restarts from page 1.
  const depsKey = JSON.stringify(deps);
  const prevDepsKey = useRef(depsKey);

  useEffect(() => {
    if (!autoLoad) return;
    if (prevDepsKey.current !== depsKey) {
      prevDepsKey.current = depsKey;
      if (page !== initialPage) {
        // The page change updates `load`, which re-runs this effect and fetches.
        setPage(initialPage);
        return;
      }
    }
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, autoLoad, depsKey]);

  const goToPage = useCallback((p: number) => {
    setPage(Math.max(1, Math.min(p, totalPages || 1)));
  }, [totalPages]);

  const changePageSize = useCallback((size: number) => {
    setPageSize(size);
    setPage(1);
  }, []);

  const reset = useCallback(() => {
    setPage(initialPage);
    setPageSize(initialPageSize);
  }, [initialPage, initialPageSize]);

  return {
    items,
    total,
    aggregates,
    page,
    pageSize,
    totalPages,
    isLoading,
    error,
    goToPage,
    changePageSize,
    setPage,
    setPageSize,
    reload: load,
    reset,
  };
}
