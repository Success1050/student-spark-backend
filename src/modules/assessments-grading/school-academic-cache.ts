/**
 * Small in-process TTL memo for rarely changing per-school academic data
 * (sessions/terms structure, assessment configs, term calendar rows).
 *
 * - Entries live for 60s and are grouped per schoolId.
 * - Any write to AcademicSession / AcademicTerm / AssessmentConfig /
 *   SchoolCalendarEvent MUST call `schoolAcademicCache.invalidate(schoolId)`
 *   AFTER the write (or its transaction) has committed.
 * - A per-school version counter prevents a load that started before an
 *   invalidation from storing stale data after it.
 * - Values are deep-cloned on read and write so callers can never mutate
 *   the cached copy.
 *
 * Single-process only (one PM2 process). If the API is ever scaled to
 * several processes, the 60s TTL bounds staleness across processes.
 */
const TTL_MS = 60_000;
const MAX_SCHOOLS = 5000;
const MAX_ENTRIES_PER_SCHOOL = 5000;

interface SchoolBucket {
  version: number;
  entries: Map<string, { expiresAt: number; value: unknown }>;
}

class SchoolAcademicCache {
  private readonly buckets = new Map<string, SchoolBucket>();

  private bucket(schoolId: string): SchoolBucket {
    let b = this.buckets.get(schoolId);
    if (!b) {
      if (this.buckets.size >= MAX_SCHOOLS) this.buckets.clear();
      b = { version: 0, entries: new Map() };
      this.buckets.set(schoolId, b);
    }
    return b;
  }

  async getOrLoad<T>(
    schoolId: string,
    key: string,
    loader: () => Promise<T>,
    shouldCache: (value: T) => boolean = () => true,
  ): Promise<T> {
    const b = this.bucket(schoolId);
    const hit = b.entries.get(key);
    if (hit && hit.expiresAt > Date.now()) {
      return structuredClone(hit.value) as T;
    }
    if (hit) b.entries.delete(key);

    const versionAtStart = b.version;
    const value = await loader();
    // Only store if nothing invalidated this school while we were loading.
    const current = this.buckets.get(schoolId);
    if (current === b && current.version === versionAtStart && shouldCache(value)) {
      if (current.entries.size >= MAX_ENTRIES_PER_SCHOOL) current.entries.clear();
      current.entries.set(key, {
        expiresAt: Date.now() + TTL_MS,
        value: structuredClone(value),
      });
    }
    return value;
  }

  invalidate(schoolId: string | null | undefined) {
    if (!schoolId) return;
    const b = this.buckets.get(schoolId);
    if (b) {
      b.version += 1;
      b.entries.clear();
    }
  }

  clearAll() {
    for (const b of this.buckets.values()) {
      b.version += 1;
      b.entries.clear();
    }
    this.buckets.clear();
  }
}

export const schoolAcademicCache = new SchoolAcademicCache();
