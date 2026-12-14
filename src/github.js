const ORG = 'gemaraproj';
const DEFAULT_REPO = `${ORG}/gemara`;
const API_BASE = 'https://api.github.com';
const DEFAULT_TIMEOUT_MS = 12000;

export class GitHubApiError extends Error {
  constructor(message, { status = 0, code = 'api_error' } = {}) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.code = code;
  }
}

export class RateLimitError extends GitHubApiError {
  constructor(message, { status = 403, retryAfterSeconds = null, resetAtMs = null, isSecondary = false } = {}) {
    super(message, { status, code: 'rate_limit' });
    this.name = 'RateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
    this.resetAtMs = resetAtMs;
    this.isSecondary = isSecondary;
  }
}

export class AuthError extends GitHubApiError {
  constructor(message, { status = 401 } = {}) {
    super(message, { status, code: status === 401 ? 'invalid_token' : 'forbidden' });
    this.name = 'AuthError';
  }
}

export class NotFoundError extends GitHubApiError {
  constructor(message) {
    super(message, { status: 404, code: 'not_found' });
    this.name = 'NotFoundError';
  }
}

export class ValidationError extends GitHubApiError {
  constructor(message) {
    super(message, { status: 422, code: 'validation_error' });
    this.name = 'ValidationError';
  }
}

export function isSafeGitHubHtmlUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname !== 'github.com') return false;
    return parsed.pathname.startsWith(`/${ORG}/`);
  } catch {
    return false;
  }
}

export function sortRepositories(repos) {
  return [...repos].sort((a, b) => {
    if (a.full_name === DEFAULT_REPO && b.full_name !== DEFAULT_REPO) return -1;
    if (b.full_name === DEFAULT_REPO && a.full_name !== DEFAULT_REPO) return 1;
    if (a.archived !== b.archived) return a.archived ? 1 : -1;
    if ((b.stargazers_count || 0) !== (a.stargazers_count || 0)) {
      return (b.stargazers_count || 0) - (a.stargazers_count || 0);
    }
    return a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
  });
}

function buildHeaders(token) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  const trimmed = typeof token === 'string' ? token.trim() : '';
  if (trimmed) {
    headers.Authorization = `Bearer ${trimmed}`;
  }
  return headers;
}

function createTimedSignal(outerSignal, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException('Request timed out', 'TimeoutError'));
  }, timeoutMs);

  const onOuterAbort = () => {
    controller.abort(outerSignal.reason || new DOMException('Aborted', 'AbortError'));
  };

  if (outerSignal) {
    if (outerSignal.aborted) {
      onOuterAbort();
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      if (outerSignal) {
        outerSignal.removeEventListener('abort', onOuterAbort);
      }
    }
  };
}

function parseRetryAfter(headerVal) {
  if (!headerVal) return null;
  const seconds = Number(headerVal);
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds);
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) {
    const diff = Math.ceil((dateMs - Date.now()) / 1000);
    return diff > 0 ? diff : 1;
  }
  return null;
}

async function parseErrorBody(res) {
  try {
    const data = await res.json();
    return typeof data?.message === 'string' ? data.message : '';
  } catch {
    return '';
  }
}

async function githubFetchJson(url, { fetchImpl = globalThis.fetch, token = '', signal, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!String(url).startsWith(`${API_BASE}/`)) {
    throw new GitHubApiError('Blocked request outside api.github.com.', { code: 'blocked_origin' });
  }

  const timed = createTimedSignal(signal, timeoutMs);
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: buildHeaders(token),
      signal: timed.signal
    });
  } catch (err) {
    timed.cleanup();
    if (err?.name === 'AbortError') {
      if (signal?.aborted) throw err;
      throw new GitHubApiError('GitHub request timed out.', { code: 'timeout' });
    }
    if (err?.name === 'TimeoutError') {
      throw new GitHubApiError('GitHub request timed out.', { code: 'timeout' });
    }
    throw new GitHubApiError('Network error while contacting GitHub.', { code: 'network_error' });
  }

  try {
    if (!res.ok) {
      const apiMessage = await parseErrorBody(res);
      const retryAfter = parseRetryAfter(res.headers?.get?.('retry-after'));
      const remaining = res.headers?.get?.('x-ratelimit-remaining');
      const resetHeader = res.headers?.get?.('x-ratelimit-reset');
      const resetAtMs = resetHeader && Number.isFinite(Number(resetHeader)) ? Number(resetHeader) * 1000 : null;

      if (res.status === 401) {
        throw new AuthError('GitHub rejected the provided token (401 Unauthorized).', { status: 401 });
      }

      if (res.status === 429 || (res.status === 403 && (remaining === '0' || retryAfter !== null || /rate limit|secondary rate/i.test(apiMessage)))) {
        const isSecondary = res.status === 429 || /secondary/i.test(apiMessage) || retryAfter !== null;
        throw new RateLimitError('GitHub API rate limit reached.', {
          status: res.status,
          retryAfterSeconds: retryAfter,
          resetAtMs,
          isSecondary
        });
      }

      if (res.status === 403) {
        throw new AuthError('GitHub denied access (403 Forbidden). Check token permissions.', { status: 403 });
      }

      if (res.status === 404) {
        throw new NotFoundError('Requested item was not found on GitHub.');
      }

      if (res.status === 422) {
        throw new ValidationError(apiMessage || 'GitHub rejected the search query (422).');
      }

      throw new GitHubApiError(`GitHub API error (${res.status}).`, { status: res.status });
    }

    try {
      return await res.json();
    } catch {
      throw new GitHubApiError('GitHub returned a non-JSON response.', { status: res.status, code: 'invalid_json' });
    }
  } finally {
    timed.cleanup();
  }
}

export function normalizeItem(raw, fallbackRepo = '') {
  let repository = fallbackRepo;
  if (!repository && typeof raw.repository_url === 'string') {
    const marker = '/repos/';
    const idx = raw.repository_url.indexOf(marker);
    if (idx !== -1) {
      repository = raw.repository_url.slice(idx + marker.length);
    }
  }

  const isPullRequest = Boolean(raw.pull_request || raw.head || raw.base);
  let merged = null;
  if (isPullRequest) {
    if (typeof raw.merged === 'boolean') {
      merged = raw.merged;
    } else if (raw.merged_at) {
      merged = true;
    } else if (raw.pull_request && 'merged_at' in raw.pull_request) {
      merged = Boolean(raw.pull_request.merged_at);
    }
  }

  const draft = typeof raw.draft === 'boolean' ? raw.draft : null;
  const htmlUrl = isSafeGitHubHtmlUrl(raw.html_url) ? raw.html_url : '';

  return {
    id: raw.id,
    number: Number(raw.number),
    repository,
    title: String(raw.title || ''),
    body: typeof raw.body === 'string' ? raw.body : '',
    state: String(raw.state || 'open').toLowerCase(),
    isPullRequest,
    merged,
    draft,
    html_url: htmlUrl,
    author: raw.user?.login ? String(raw.user.login) : 'unknown',
    updated_at: raw.updated_at ? String(raw.updated_at) : '',
    labels: Array.isArray(raw.labels)
      ? raw.labels.map((l) => ({
          name: String(l?.name || ''),
          color: /^[0-9a-fA-F]{6}$/.test(String(l?.color || '')) ? String(l.color) : ''
        })).filter((l) => l.name)
      : []
  };
}

export async function discoverRepositories({ fetchImpl = globalThis.fetch, token = '', signal } = {}) {
  const perPage = 100;
  let page = 1;
  const all = [];

  while (true) {
    const url = `${API_BASE}/orgs/${ORG}/repos?type=public&per_page=${perPage}&page=${page}`;
    const timed = createTimedSignal(signal, DEFAULT_TIMEOUT_MS);
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        headers: buildHeaders(token),
        signal: timed.signal
      });
    } catch (err) {
      timed.cleanup();
      if (err?.name === 'AbortError' && signal?.aborted) throw err;
      throw new GitHubApiError('Failed to discover organization repositories.', { code: 'network_error' });
    }

    try {
      if (!res.ok) {
        if (res.status === 401) throw new AuthError('Invalid GitHub token.', { status: 401 });
        if (res.status === 403 || res.status === 429) {
          throw new RateLimitError('Rate limited during repository discovery.', { status: res.status });
        }
        throw new GitHubApiError(`Repository discovery failed (${res.status}).`, { status: res.status });
      }
      const items = await res.json();
      if (!Array.isArray(items)) {
        throw new GitHubApiError('Unexpected repository discovery response.', { code: 'invalid_json' });
      }
      for (const raw of items) {
        if (!raw?.full_name?.startsWith(`${ORG}/`)) continue;
        all.push({
          full_name: String(raw.full_name),
          name: String(raw.name || ''),
          description: typeof raw.description === 'string' ? raw.description : '',
          archived: Boolean(raw.archived),
          has_issues: Boolean(raw.has_issues),
          open_issues_count: Number(raw.open_issues_count || 0),
          stargazers_count: Number(raw.stargazers_count || 0),
          pushed_at: typeof raw.pushed_at === 'string' ? raw.pushed_at : ''
        });
      }
      const linkHeader = res.headers?.get?.('link') || '';
      const hasNext = /rel="next"/.test(linkHeader);
      if (!hasNext && items.length < perPage) break;
      if (items.length === 0) break;
      page += 1;
    } finally {
      timed.cleanup();
    }
  }

  return sortRepositories(all);
}

export async function fetchExactItem({ repo, number, hintType = null, fetchImpl = globalThis.fetch, token = '', signal } = {}) {
  if (!String(repo || '').startsWith(`${ORG}/`)) {
    throw new ValidationError(`Repository must belong to ${ORG}.`);
  }

  const issueUrl = `${API_BASE}/repos/${repo}/issues/${number}`;
  const rawIssue = await githubFetchJson(issueUrl, { fetchImpl, token, signal });
  let normalized = normalizeItem(rawIssue, repo);

  if (normalized.isPullRequest || hintType === 'pr') {
    try {
      const prUrl = `${API_BASE}/repos/${repo}/pulls/${number}`;
      const rawPr = await githubFetchJson(prUrl, { fetchImpl, token, signal });
      normalized = normalizeItem({ ...rawIssue, ...rawPr, pull_request: rawIssue.pull_request || {} }, repo);
    } catch (err) {
      if (err?.name === 'AbortError' || err instanceof RateLimitError || err instanceof AuthError) {
        throw err;
      }
      // Keep issue payload if PR detail endpoint fails non-critically
    }
  }

  return normalized;
}

export async function searchGitHub({ queries, fetchImpl = globalThis.fetch, token = '', signal } = {}) {
  const deduped = new Map();
  let incompleteResults = false;
  let totalCountMax = 0;
  const executedQueries = [];

  for (const queryObj of queries) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const url = `${API_BASE}/search/issues?q=${encodeURIComponent(queryObj.q)}&per_page=30`;
    const data = await githubFetchJson(url, { fetchImpl, token, signal });

    if (!data || !Array.isArray(data.items)) {
      throw new GitHubApiError('Unexpected search response from GitHub.', { code: 'invalid_json' });
    }

    if (data.incomplete_results) {
      incompleteResults = true;
    }
    if (Number.isFinite(Number(data.total_count))) {
      totalCountMax = Math.max(totalCountMax, Number(data.total_count));
    }

    executedQueries.push({
      q: queryObj.q,
      returned: data.items.length,
      total_count: Number(data.total_count || 0),
      incomplete_results: Boolean(data.incomplete_results)
    });

    for (const rawItem of data.items) {
      const item = normalizeItem(rawItem);
      const key = item.repository ? `${item.repository}#${item.number}` : `id:${item.id}`;
      if (!deduped.has(key)) {
        deduped.set(key, item);
      }
    }
  }

  return {
    items: Array.from(deduped.values()),
    incompleteResults,
    totalCountMax,
    executedQueries
  };
}
