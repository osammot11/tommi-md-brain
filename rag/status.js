import { indexKey, publicConfig } from './config.js';

export function ragStatus(config, store) {
  const active = store.activeIndex();
  const configured = indexKey(config).key;
  const indexes = store.listIndexes().map(index => ({
    key: index.key, provider: index.provider, model: index.model, dimensions: index.dimensions,
    model_version: index.model_version, status: index.status, active: !!index.active,
    last_indexed_at: index.last_indexed_at, chunking: index.config, ...store.stats(index.id)
  }));
  const today = new Date().toISOString().slice(0, 10);
  const indexSpend = store.spent('index');
  const runs = store.lastRuns(10);
  const holder = store.leaseHolder('indexer');
  return {
    enabled: config.enabled,
    auto_index_embeddings: config.autoIndex,
    folders: config.folders,
    embedding: publicConfig(config).embedding,
    configured_index: configured,
    active_index: active?.key || null,
    configured_matches_active: active ? active.key === configured : false,
    indexes,
    database: { path: store.file, size_bytes: store.sizeBytes() },
    spend: {
      limit_usd: config.spendLimitUsd,
      index_usd: Number(indexSpend.usd.toFixed(6)),
      index_tokens: indexSpend.tokens,
      remaining_usd: Number(Math.max(0, config.spendLimitUsd - indexSpend.usd).toFixed(6)),
      query_today_usd: Number(store.spent('query', today).usd.toFixed(6)),
      query_daily_limit_usd: config.queryDailyLimitUsd
    },
    indexing: {
      running: !!holder,
      last_run: runs[0] ? { kind: runs[0].kind, status: runs[0].status, started_at: runs[0].started_at, finished_at: runs[0].finished_at, error: runs[0].error, stats: runs[0].stats } : null,
      recent_failures: runs.filter(r => r.status === 'failed').map(r => ({ at: r.started_at, kind: r.kind, error: r.error })),
      skipped: active ? store.skipped(active.id) : []
    },
    search: store.queryStats().map(r => ({ mode: r.mode, count: r.count, avg_ms: Number(r.avg_ms.toFixed(1)), max_ms: Number(r.max_ms.toFixed(1)) }))
  };
}
