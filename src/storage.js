const ORG = 'gemaraproj';
const DEFAULT_REPO = `${ORG}/gemara`;
const DEFAULT_SCOPE = `repo:${DEFAULT_REPO}`;
const PREFS_KEY = 'gemara-issue-check-prefs-v1';
const REPOS_CACHE_KEY = 'gemara-issue-check-repos-cache-v1';
const REPOS_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

const VALID_TYPES = new Set(['all', 'issues', 'prs']);
const VALID_STATES = new Set(['all', 'open', 'closed']);

function getLocalStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function isValidScope(scope, repositories = []) {
  if (scope === `org:${ORG}`) return true;
  if (typeof scope !== 'string' || !scope.startsWith(`repo:${ORG}/`)) return false;
  const fullName = scope.slice('repo:'.length);
  if (repositories.length === 0) {
    return fullName === DEFAULT_REPO;
  }
  return repositories.some((repo) => repo.full_name === fullName);
}

export function loadPreferences(repositories = []) {
  const defaults = { scope: DEFAULT_SCOPE, type: 'all', state: 'all' };
  const ls = getLocalStorage();
  if (!ls) return defaults;

  try {
    const raw = ls.getItem(PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return defaults;

    const scope = isValidScope(parsed.scope, repositories) ? parsed.scope : DEFAULT_SCOPE;
    const type = VALID_TYPES.has(parsed.type) ? parsed.type : 'all';
    const state = VALID_STATES.has(parsed.state) ? parsed.state : 'all';
    return { scope, type, state };
  } catch {
    return defaults;
  }
}

export function savePreferences(prefs, repositories = []) {
  const ls = getLocalStorage();
  if (!ls) return;

  const safe = {
    scope: isValidScope(prefs?.scope, repositories) ? prefs.scope : DEFAULT_SCOPE,
    type: VALID_TYPES.has(prefs?.type) ? prefs.type : 'all',
    state: VALID_STATES.has(prefs?.state) ? prefs.state : 'all'
  };

  try {
    ls.setItem(PREFS_KEY, JSON.stringify(safe));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function validateRepositoryRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const fullName = typeof raw.full_name === 'string' ? raw.full_name.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!fullName.startsWith(`${ORG}/`) || !name) return null;

  return {
    full_name: fullName,
    name,
    description: typeof raw.description === 'string' ? raw.description : '',
    archived: Boolean(raw.archived),
    has_issues: Boolean(raw.has_issues),
    open_issues_count: Number.isFinite(Number(raw.open_issues_count)) ? Number(raw.open_issues_count) : 0,
    stargazers_count: Number.isFinite(Number(raw.stargazers_count)) ? Number(raw.stargazers_count) : 0,
    pushed_at: typeof raw.pushed_at === 'string' ? raw.pushed_at : ''
  };
}

export function validateRepositorySnapshot(raw) {
  if (!raw || typeof raw !== 'object' || raw.organization !== ORG) return null;
  if (!Array.isArray(raw.repositories)) return null;

  const repositories = raw.repositories.map(validateRepositoryRecord).filter(Boolean);
  if (repositories.length === 0) return null;

  return {
    organization: ORG,
    generated_at: typeof raw.generated_at === 'string' ? raw.generated_at : '',
    count: repositories.length,
    repositories
  };
}

export function loadCachedRepositories(now = Date.now()) {
  const ls = getLocalStorage();
  if (!ls) return null;

  try {
    const raw = ls.getItem(REPOS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const cachedAt = Number(parsed.cached_at || 0);
    if (!Number.isFinite(cachedAt) || now - cachedAt > REPOS_TTL_MS) {
      return null;
    }
    const snapshot = validateRepositorySnapshot(parsed.data);
    if (!snapshot) return null;
    return { ...snapshot, cached_at: cachedAt };
  } catch {
    return null;
  }
}

export function saveCachedRepositories(snapshot, now = Date.now()) {
  const ls = getLocalStorage();
  if (!ls) return;
  const validated = validateRepositorySnapshot(snapshot);
  if (!validated) return;

  try {
    ls.setItem(
      REPOS_CACHE_KEY,
      JSON.stringify({
        cached_at: now,
        data: validated
      })
    );
  } catch {
    // Ignore storage quota errors
  }
}

export class MemoryCache {
  constructor({ maxEntries = 50, ttlMs = 5 * 60 * 1000 } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.map = new Map();
  }

  get(key, now = Date.now()) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (now - entry.createdAt > this.ttlMs) {
      this.map.delete(key);
      return null;
    }
    // Refresh LRU order
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key, value, now = Date.now()) {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, { value, createdAt: now });
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}

export function buildCacheKey({ kind, scope, query, type, state, authMode }) {
  return JSON.stringify([
    kind || 'search',
    scope || DEFAULT_SCOPE,
    String(query || '').trim(),
    type || 'all',
    state || 'all',
    authMode === 'token' ? 'token' : 'anon'
  ]);
}
