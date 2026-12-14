import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSearchQueries,
  classifyMatchLabel,
  parseExactReference,
  rankCandidates,
  sanitizeSearchTerm,
  tokenize
} from '../src/search.js';
import {
  AuthError,
  GitHubApiError,
  NotFoundError,
  RateLimitError,
  ValidationError,
  discoverRepositories,
  fetchExactItem,
  isSafeGitHubHtmlUrl,
  searchGitHub
} from '../src/github.js';
import { MemoryCache, buildCacheKey, isValidScope } from '../src/storage.js';

function makeJsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}

test('parseExactReference handles bare numbers, qualified refs, Gemara URLs, and #AssessmentLog text', () => {
  assert.deepEqual(parseExactReference('#754', 'repo:gemaraproj/gemara'), {
    kind: 'exact',
    repo: 'gemaraproj/gemara',
    number: 754,
    hintType: null
  });

  assert.deepEqual(parseExactReference('754', 'repo:gemaraproj/go-gemara'), {
    kind: 'exact',
    repo: 'gemaraproj/go-gemara',
    number: 754,
    hintType: null
  });

  const ambiguous = parseExactReference('#754', 'org:gemaraproj');
  assert.equal(ambiguous.kind, 'ambiguous_number');
  assert.equal(ambiguous.number, 754);

  assert.deepEqual(parseExactReference('gemaraproj/gemara#754', 'org:gemaraproj'), {
    kind: 'exact',
    repo: 'gemaraproj/gemara',
    number: 754,
    hintType: null
  });

  // #AssessmentLog must remain searchable text, not an issue reference
  assert.deepEqual(parseExactReference('#AssessmentLog', 'repo:gemaraproj/gemara'), {
    kind: 'text'
  });
  assert.deepEqual(parseExactReference('#EvaluationLog', 'org:gemaraproj'), {
    kind: 'text'
  });

  const outOfOrgRef = parseExactReference('other-org/repo#12', 'repo:gemaraproj/gemara');
  assert.equal(outOfOrgRef.kind, 'invalid_reference');

  const validUrl = parseExactReference(
    'https://github.com/gemaraproj/gemara/pull/750/?tab=files#discussion_r1',
    'org:gemaraproj'
  );
  assert.deepEqual(validUrl, {
    kind: 'exact',
    repo: 'gemaraproj/gemara',
    number: 750,
    hintType: 'pr'
  });

  const validIssueUrl = parseExactReference(
    'https://github.com/gemaraproj/gemara/issues/754/',
    'org:gemaraproj'
  );
  assert.deepEqual(validIssueUrl, {
    kind: 'exact',
    repo: 'gemaraproj/gemara',
    number: 754,
    hintType: 'issue'
  });

  assert.equal(
    parseExactReference('https://github.com/facebook/react/issues/1', 'repo:gemaraproj/gemara').kind,
    'invalid_reference'
  );
  assert.equal(
    parseExactReference('https://example.com/gemaraproj/gemara/issues/1', 'repo:gemaraproj/gemara').kind,
    'invalid_reference'
  );
  assert.equal(
    parseExactReference('https://github.com/gemaraproj/gemara/blob/main/README.md', 'repo:gemaraproj/gemara').kind,
    'invalid_reference'
  );
});

test('tokenize preserves Gemara terms, short tokens (CUE, OCI), hyphenated fields, and #TypeNames', () => {
  const tokens = tokenize(
    'CUE vet and cue2openapi with OCI digest in #AssessmentLog #EvaluationLog #AuditLog: reference-id, entry-id, parameter-values, valid-from, valid-until, $ref, $id, GuidanceCatalog, ControlCatalog, Policy, assessment-plans, evaluation-methods, executor, applicability, retention, effective'
  );
  for (const expected of [
    'cue',
    'vet',
    'cue2openapi',
    'oci',
    'digest',
    'assessmentlog',
    'evaluationlog',
    'auditlog',
    'reference-id',
    'entry-id',
    'parameter-values',
    'valid-from',
    'valid-until',
    '$ref',
    '$id',
    'guidancecatalog',
    'controlcatalog',
    'policy',
    'assessment-plans',
    'evaluation-methods',
    'executor',
    'applicability',
    'retention',
    'effective'
  ]) {
    assert.ok(tokens.includes(expected), `Expected token ${expected} in ${JSON.stringify(tokens)}`);
  }

  assert.deepEqual(tokenize('... !!! ??? ---'), []);
  assert.deepEqual(tokenize('the and for with this is a bug error'), []);
});

test('buildSearchQueries isolates qualifiers and respects request budget and filters', () => {
  const res = buildSearchQueries({
    title: 'org:evil repo:other/repo is:closed #AssessmentLog CUE OCI',
    description: 'Conflicting parameter-values and reference-id in evaluation-methods',
    scope: 'repo:gemaraproj/gemara',
    type: 'all',
    state: 'all',
    maxQueries: 3
  });

  assert.ok(res.queries.length >= 1 && res.queries.length <= 3);
  for (const qObj of res.queries) {
    assert.ok(qObj.q.startsWith('repo:gemaraproj/gemara '));
    assert.ok(!qObj.q.includes('is:issue'));
    assert.ok(!qObj.q.includes('is:pr'));
    assert.ok(!qObj.q.includes('org:evil'));
    assert.ok(!qObj.q.includes('repo:other/repo'));
  }

  const prOpen = buildSearchQueries({
    title: 'Update CUE evaluation-methods',
    scope: 'org:gemaraproj',
    type: 'prs',
    state: 'open'
  });
  assert.ok(prOpen.queries[0].q.startsWith('org:gemaraproj is:pr is:open '));

  assert.equal(sanitizeSearchTerm('author:someone'), 'author someone');
});

test('rankCandidates weights title above body, differentiates topics, and breaks ties deterministically', () => {
  const candidates = [
    {
      id: 1,
      number: 101,
      repository: 'gemaraproj/gemara',
      title: 'Update README formatting',
      body: 'Mentions #AssessmentLog and executor in passing.',
      updated_at: '2026-01-01T00:00:00Z'
    },
    {
      id: 2,
      number: 102,
      repository: 'gemaraproj/gemara',
      title: 'Assessment log rejects two results from different executors',
      body: 'Detailed reproduction for #AssessmentLog and executor.',
      updated_at: '2026-01-02T00:00:00Z'
    },
    {
      id: 3,
      number: 103,
      repository: 'gemaraproj/go-gemara',
      title: 'Clarify AssessmentLog executor field',
      body: 'Go struct mapping.',
      updated_at: '2026-01-03T00:00:00Z'
    }
  ];

  const ranked = rankCandidates(candidates, {
    title: 'Assessment log rejects two results from different executors',
    description: ''
  });

  assert.equal(ranked[0].number, 102);
  assert.equal(ranked[ranked.length - 1].number, 101);
  assert.ok(ranked[0].matchedTerms.includes('assessment'));
  assert.ok(!/duplicate confidence|probability/i.test(classifyMatchLabel(ranked[0].score)));

  // Deterministic tie-breaking
  const tied = rankCandidates(
    [
      { id: 10, number: 5, repository: 'gemaraproj/gemara', title: 'CUE reference-id bug', body: '', updated_at: '2026-01-01T00:00:00Z' },
      { id: 11, number: 2, repository: 'gemaraproj/gemara', title: 'CUE reference-id bug', body: '', updated_at: '2026-01-05T00:00:00Z' }
    ],
    { title: 'CUE reference-id bug', description: '' }
  );
  assert.equal(tied[0].number, 2);
});

test('discoverRepositories paginates, preserves archived and issue-disabled repos, and puts gemara first', async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    full_name: `gemaraproj/repo-${i}`,
    name: `repo-${i}`,
    archived: i === 0,
    has_issues: i !== 1,
    stargazers_count: 100 - i
  }));
  const page2 = [
    {
      full_name: 'gemaraproj/gemara',
      name: 'gemara',
      archived: false,
      has_issues: true,
      stargazers_count: 50
    }
  ];

  let calls = 0;
  const mockFetch = async (url) => {
    calls += 1;
    const pageParam = new URL(url).searchParams.get('page');
    if (pageParam === '1') {
      return makeJsonResponse(page1, {
        headers: { Link: '<https://api.github.com/orgs/gemaraproj/repos?page=2>; rel="next"' }
      });
    }
    return makeJsonResponse(page2);
  };

  const repos = await discoverRepositories({ fetchImpl: mockFetch });
  assert.equal(calls, 2);
  assert.equal(repos.length, 101);
  assert.equal(repos[0].full_name, 'gemaraproj/gemara');
  assert.ok(repos.some((r) => r.archived === true));
  assert.ok(repos.some((r) => r.has_issues === false));
});

test('searchGitHub deduplicates across repositories and surfaces incomplete_results', async () => {
  const mockFetch = async (url) => {
    if (url.includes('q1')) {
      return makeJsonResponse({
        total_count: 2,
        incomplete_results: false,
        items: [
          {
            id: 1,
            number: 10,
            repository_url: 'https://api.github.com/repos/gemaraproj/gemara',
            html_url: 'https://github.com/gemaraproj/gemara/issues/10',
            title: 'Issue 10 in gemara',
            state: 'open',
            user: { login: 'alice' },
            labels: []
          },
          {
            id: 2,
            number: 10,
            repository_url: 'https://api.github.com/repos/gemaraproj/go-gemara',
            html_url: 'https://github.com/gemaraproj/go-gemara/issues/10',
            title: 'Issue 10 in go-gemara',
            state: 'open',
            user: { login: 'bob' },
            labels: []
          }
        ]
      });
    }
    return makeJsonResponse({
      total_count: 1,
      incomplete_results: true,
      items: [
        {
          id: 1,
          number: 10,
          repository_url: 'https://api.github.com/repos/gemaraproj/gemara',
          html_url: 'https://github.com/gemaraproj/gemara/issues/10',
          title: 'Issue 10 in gemara',
          state: 'open',
          user: { login: 'alice' },
          labels: []
        }
      ]
    });
  };

  const result = await searchGitHub({
    queries: [{ q: 'q1' }, { q: 'q2' }],
    fetchImpl: mockFetch
  });

  assert.equal(result.items.length, 2);
  assert.equal(result.incompleteResults, true);
  assert.deepEqual(
    result.items.map((i) => `${i.repository}#${i.number}`).sort(),
    ['gemaraproj/gemara#10', 'gemaraproj/go-gemara#10']
  );
});

test('fetchExactItem uses authoritative PR metadata for merged vs closed PRs', async () => {
  const mockFetch = async (url) => {
    if (url.endsWith('/issues/42')) {
      return makeJsonResponse({
        id: 42,
        number: 42,
        html_url: 'https://github.com/gemaraproj/gemara/pull/42',
        title: 'Closed unmerged PR',
        state: 'closed',
        pull_request: { url: 'https://api.github.com/repos/gemaraproj/gemara/pulls/42' },
        user: { login: 'alice' },
        labels: []
      });
    }
    if (url.endsWith('/pulls/42')) {
      return makeJsonResponse({
        id: 42,
        number: 42,
        state: 'closed',
        merged: false,
        merged_at: null,
        draft: false
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const item = await fetchExactItem({
    repo: 'gemaraproj/gemara',
    number: 42,
    fetchImpl: mockFetch
  });

  assert.equal(item.isPullRequest, true);
  assert.equal(item.state, 'closed');
  assert.equal(item.merged, false);
});

test('error handling covers 401, 403, 429, 404, 422, non-JSON, and network failures', async () => {
  await assert.rejects(
    () => fetchExactItem({
      repo: 'gemaraproj/gemara',
      number: 1,
      fetchImpl: async () => makeJsonResponse({ message: 'Bad credentials' }, { status: 401 })
    }),
    AuthError
  );

  await assert.rejects(
    () => searchGitHub({
      queries: [{ q: 'repo:gemaraproj/gemara test' }],
      fetchImpl: async () => makeJsonResponse(
        { message: 'API rate limit exceeded' },
        { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1900000000' } }
      )
    }),
    (err) => err instanceof RateLimitError && err.resetAtMs === 1900000000 * 1000
  );

  await assert.rejects(
    () => searchGitHub({
      queries: [{ q: 'repo:gemaraproj/gemara test' }],
      fetchImpl: async () => makeJsonResponse(
        { message: 'secondary rate limit' },
        { status: 429, headers: { 'retry-after': '45' } }
      )
    }),
    (err) => err instanceof RateLimitError && err.retryAfterSeconds === 45 && err.isSecondary === true
  );

  await assert.rejects(
    () => fetchExactItem({
      repo: 'gemaraproj/gemara',
      number: 999999,
      fetchImpl: async () => makeJsonResponse({ message: 'Not Found' }, { status: 404 })
    }),
    NotFoundError
  );

  await assert.rejects(
    () => searchGitHub({
      queries: [{ q: 'repo:gemaraproj/gemara bad' }],
      fetchImpl: async () => makeJsonResponse({ message: 'Validation Failed' }, { status: 422 })
    }),
    ValidationError
  );

  await assert.rejects(
    () => searchGitHub({
      queries: [{ q: 'repo:gemaraproj/gemara test' }],
      fetchImpl: async () => new Response('<html>bad gateway</html>', { status: 200 })
    }),
    (err) => err instanceof GitHubApiError && err.code === 'invalid_json'
  );

  await assert.rejects(
    () => searchGitHub({
      queries: [{ q: 'repo:gemaraproj/gemara test' }],
      fetchImpl: async () => { throw new TypeError('Failed to fetch'); }
    }),
    (err) => err instanceof GitHubApiError && err.code === 'network_error'
  );
});

test('MemoryCache enforces TTL and bounded eviction and buildCacheKey excludes tokens', () => {
  const cache = new MemoryCache({ maxEntries: 2, ttlMs: 1000 });
  cache.set('a', 1, 100);
  cache.set('b', 2, 100);
  cache.set('c', 3, 100);
  assert.equal(cache.size, 2);
  assert.equal(cache.get('a', 200), null);
  assert.equal(cache.get('b', 200), 2);
  assert.equal(cache.get('b', 1500), null);

  const key = buildCacheKey({
    kind: 'search',
    scope: 'repo:gemaraproj/gemara',
    query: 'CUE',
    type: 'all',
    state: 'all',
    authMode: 'token'
  });
  assert.ok(!key.includes('ghp_'));
  assert.ok(isValidScope('repo:gemaraproj/gemara', []));
  assert.ok(!isValidScope('repo:other/repo', []));
  assert.ok(isSafeGitHubHtmlUrl('https://github.com/gemaraproj/gemara/issues/754'));
  assert.ok(!isSafeGitHubHtmlUrl('javascript:alert(1)'));
  assert.ok(!isSafeGitHubHtmlUrl('https://github.com/other/repo/issues/1'));
});
