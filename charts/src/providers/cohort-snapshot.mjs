// Select one common observation time before applying a response size cap.
// A page may arrive oldest first and the newest hour can be incomplete.
export function cohortSnapshot(result, cap = 25) {
  const rows = Array.isArray(result) ? result : result?.data;
  if (!Array.isArray(rows) || !rows.length) return result;
  const buckets = new Map(),
    groups = new Set();
  for (const row of rows) {
    if (!Number.isSafeInteger(row?.t) || !row?.cohort || row.t < 0 || row.t > 8640000000000000) continue;
    const key = JSON.stringify([row.coin, row.cohort_type, row.cohort]);
    groups.add(key);
    if (!buckets.has(row.t)) buckets.set(row.t, new Map());
    buckets.get(row.t).set(key, row);
  }
  const times = [...buckets.keys()].sort((a, b) => b - a);
  const complete = times.find((t) => buckets.get(t).size === groups.size);
  const selected = complete ?? times[0];
  const newest = selected == null ? [] : [...buckets.get(selected).values()];
  const meta = Array.isArray(result) ? {} : result;
  return {
    ...meta,
    data: newest.slice(0, cap),
    asOf: selected == null ? null : new Date(selected).toISOString(),
    totalAvailable: rows.length,
    truncated: rows.length > cap || Boolean(meta.truncated),
    selection: 'latest_aligned_observation_in_response',
    incomplete:
      complete == null ||
      newest.length > cap ||
      Boolean(meta.has_more || meta.meta?.truncated || meta.truncated),
    newerPartialObservation: times[0] !== selected,
  };
}
