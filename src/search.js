const ORG = 'gemaraproj';
const DEFAULT_REPO = `${ORG}/gemara`;
const DEFAULT_SCOPE = `repo:${DEFAULT_REPO}`;

const STOPWORDS = new Set([
  'a', 'about', 'after', 'all', 'also', 'am', 'an', 'and', 'any', 'are', 'as', 'at',
  'be', 'because', 'been', 'before', 'being', 'between', 'both', 'but', 'by',
  'can', 'could', 'did', 'do', 'does', 'doing', 'done', 'during',
  'each', 'either', 'else', 'even', 'every',
  'for', 'from', 'further',
  'get', 'gets', 'getting', 'got',
  'had', 'has', 'have', 'having', 'he', 'her', 'here', 'hers', 'herself', 'him', 'himself', 'his', 'how',
  'i', 'if', 'in', 'into', 'is', 'it', 'its', 'itself',
  'just', 'like', 'make', 'makes', 'making', 'many', 'may', 'me', 'might', 'more', 'most', 'must', 'my', 'myself',
  'need', 'needs', 'neither', 'no', 'nor', 'now',
  'of', 'off', 'on', 'once', 'only', 'or', 'other', 'our', 'ours', 'ourselves', 'out', 'over', 'own',
  'please', 'same', 'she', 'should', 'so', 'some', 'such',
  'than', 'that', 'the', 'their', 'theirs', 'them', 'themselves', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'to', 'too',
  'under', 'until', 'up', 'use', 'used', 'using',
  'very', 'want', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'while', 'who', 'whom', 'why', 'will', 'with', 'would',
  'you', 'your', 'yours', 'yourself', 'yourselves',
  'issue', 'bug', 'error', 'problem', 'question', 'feature', 'request', 'expected', 'actual', 'behavior', 'behaviour'
]);

const TECH_SYNONYMS = new Map([
  ['draft7', 'draft-07'],
  ['draft07', 'draft-07'],
  ['draft4', 'draft-04'],
  ['draft04', 'draft-04'],
  ['draft6', 'draft-06'],
  ['draft06', 'draft-06'],
  ['draft2019-09', '2019-09'],
  ['draft-2019-09', '2019-09'],
  ['draft2020-12', '2020-12'],
  ['draft-2020-12', '2020-12']
]);

const PRESERVED_SHORT_TOKENS = new Set([
  'id', 'ci', 'cd', 'pr', 'ui', 'ux', '404', '500', '403', '401', '429', '200',
  'cue', 'oci', 'go', 'os', 'v1', 'v2', 'rss', 'cli', 'api', 'url', 'uri', 'iri',
  'svg', 'css', 'dom', 'ts', 'js', 'not'
]);

const GITHUB_QUALIFIER_PREFIX = /^(repo|org|user|owner|author|assignee|mentions|commenter|involves|is|state|type|in|label|no|language|created|updated|closed|merged|sort|archived|draft|reason|linked|milestone|project):/i;

export function parseExactReference(rawInput, scope = DEFAULT_SCOPE) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) {
    return { kind: 'empty' };
  }

  // 1. Bare number: #754 or 754 (type names like #AssessmentLog remain searchable text)
  const bareMatch = /^#?(\d{1,7})$/.exec(trimmed);
  if (bareMatch) {
    const number = Number(bareMatch[1]);
    if (number <= 0) {
      return { kind: 'invalid_reference', message: 'Issue or pull request numbers must be positive.' };
    }
    if (scope === `org:${ORG}`) {
      return {
        kind: 'ambiguous_number',
        number,
        message: `#${number} is ambiguous across all ${ORG} repositories. Select a specific repository or enter ${ORG}/repo#${number}.`
      };
    }
    if (scope.startsWith(`repo:${ORG}/`)) {
      const repo = scope.slice('repo:'.length);
      return { kind: 'exact', repo, number, hintType: null };
    }
    return { kind: 'invalid_reference', message: 'Selected scope is not valid for number lookup.' };
  }

  // 2. Qualified reference: owner/repo#754
  const qualifiedMatch = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d{1,7})$/.exec(trimmed);
  if (qualifiedMatch) {
    const [, owner, repoName, numStr] = qualifiedMatch;
    const number = Number(numStr);
    if (owner.toLowerCase() !== ORG) {
      return {
        kind: 'invalid_reference',
        message: `Only repositories in ${ORG} are supported (got ${owner}/${repoName}).`
      };
    }
    if (number <= 0) {
      return { kind: 'invalid_reference', message: 'Issue or pull request numbers must be positive.' };
    }
    return { kind: 'exact', repo: `${ORG}/${repoName}`, number, hintType: null };
  }

  // 3. GitHub URL: https://github.com/gemaraproj/<repo>/issues/<n> or /pull/<n>
  if (/^https?:\/\//i.test(trimmed)) {
    let url;
    try {
      url = new URL(trimmed);
    } catch {
      return { kind: 'invalid_reference', message: 'That URL could not be parsed.' };
    }

    const hostname = url.hostname.toLowerCase();
    if (hostname !== 'github.com' && hostname !== 'www.github.com') {
      return {
        kind: 'invalid_reference',
        message: 'Only github.com issue or pull request URLs are supported.'
      };
    }

    const cleanPath = url.pathname.replace(/\/+$/, '');
    const pathMatch = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(issues|pull)\/(\d{1,7})$/.exec(cleanPath);
    if (!pathMatch) {
      return {
        kind: 'invalid_reference',
        message: `Supported URLs must point to a GitHub issue or pull request (e.g. /${DEFAULT_REPO}/issues/754).`
      };
    }

    const [, owner, repoName, kindSegment, numStr] = pathMatch;
    const number = Number(numStr);
    if (owner.toLowerCase() !== ORG) {
      return {
        kind: 'invalid_reference',
        message: `Only ${ORG} URLs are supported (got ${owner}/${repoName}).`
      };
    }
    if (number <= 0) {
      return { kind: 'invalid_reference', message: 'Issue or pull request numbers must be positive.' };
    }

    return {
      kind: 'exact',
      repo: `${ORG}/${repoName}`,
      number,
      hintType: kindSegment === 'pull' ? 'pr' : 'issue'
    };
  }

  return { kind: 'text' };
}

export function normalizeToken(raw) {
  const lower = String(raw || '').toLowerCase();
  return TECH_SYNONYMS.get(lower) || lower;
}

export function tokenize(text) {
  const input = String(text || '');
  if (!input.trim()) return [];

  const tokens = [];
  // Match $keywords ($ref, $id), hyphenated terms (reference-id, parameter-values), route paths /foo/bar, #TypeNames (#AssessmentLog), and alphanumeric words
  const pattern = /\$[A-Za-z][A-Za-z0-9_-]*|[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+|\/[A-Za-z0-9._~/-]+|#[A-Za-z0-9_-]+|[A-Za-z0-9_]+/g;
  const matches = input.match(pattern) || [];

  for (const raw of matches) {
    // Route paths like /docs/guides/getting-started -> add segments
    if (raw.startsWith('/')) {
      const segments = raw
        .split('/')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length >= 2 && !STOPWORDS.has(s));
      for (const seg of segments) {
        tokens.push(normalizeToken(seg));
      }
      continue;
    }

    // CUE type names or anchors like #AssessmentLog / #EvaluationLog -> strip # and keep
    if (raw.startsWith('#')) {
      const cleaned = raw.slice(1).toLowerCase();
      if (cleaned.length >= 2 && !STOPWORDS.has(cleaned)) {
        tokens.push(normalizeToken(cleaned));
      }
      continue;
    }

    const norm = normalizeToken(raw);
    if (norm.startsWith('$')) {
      tokens.push(norm);
      // Also emit bare name without $ for recall if body omits $
      const bare = norm.slice(1);
      if (bare.length >= 2) tokens.push(bare);
      continue;
    }

    if (STOPWORDS.has(norm)) continue;
    if (norm.length < 3 && !PRESERVED_SHORT_TOKENS.has(norm) && !/^\d+$/.test(norm)) {
      continue;
    }
    tokens.push(norm);
  }

  return tokens;
}

export function sanitizeSearchTerm(token) {
  let clean = String(token || '').replace(/[\r\n\t"]/g, ' ').trim();
  if (!clean) return '';
  if (GITHUB_QUALIFIER_PREFIX.test(clean)) {
    clean = clean.replace(/:/g, ' ');
  }
  clean = clean.replace(/[()[\]{}]/g, '').trim();
  if (!clean) return '';
  if (clean.includes('$') || clean.includes('/') || clean.includes(':')) {
    return `"${clean}"`;
  }
  return clean;
}

function uniqueOrdered(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function buildSearchQueries({
  title = '',
  description = '',
  scope = DEFAULT_SCOPE,
  type = 'all',
  state = 'all',
  maxQueries = 3
}) {
  const titleTokens = uniqueOrdered(tokenize(title));
  const descTokens = uniqueOrdered(tokenize(description));
  const combinedTokens = uniqueOrdered([...titleTokens, ...descTokens]);

  if (combinedTokens.length === 0) {
    return { queries: [], qualifiers: [], githubSearchUrl: null, tokens: [] };
  }

  const qualifiers = [];
  if (scope === `org:${ORG}`) {
    qualifiers.push(`org:${ORG}`);
  } else if (scope.startsWith(`repo:${ORG}/`)) {
    qualifiers.push(scope);
  } else {
    qualifiers.push(DEFAULT_SCOPE);
  }

  if (type === 'issues') qualifiers.push('is:issue');
  if (type === 'prs') qualifiers.push('is:pr');
  if (state === 'open') qualifiers.push('is:open');
  if (state === 'closed') qualifiers.push('is:closed');

  const qualifierStr = qualifiers.join(' ');
  const candidateTermSets = [];

  // Prefer tokens with $ or hyphens or digits as high-signal technical terms
  const isTechnical = (t) => t.startsWith('$') || t.includes('-') || /^\d+$/.test(t);
  const technicalTokens = combinedTokens.filter(isTechnical);

  // Query 1: Top 4-5 title tokens (or top 5 description tokens if title is empty)
  const primarySource = titleTokens.length > 0 ? titleTokens : descTokens;
  candidateTermSets.push(primarySource.slice(0, 5));

  // Query 2: Technical terms + top 2-3 primary terms (bounded for recall)
  if (technicalTokens.length > 0 || descTokens.length > 0) {
    const q2 = uniqueOrdered([
      ...technicalTokens.slice(0, 3),
      ...primarySource.slice(0, 3),
      ...descTokens.slice(0, 2)
    ]).slice(0, 5);
    candidateTermSets.push(q2);
  }

  // Query 3: Shorter high-signal subset (first 3 tokens) to avoid over-constraining
  if (primarySource.length > 3) {
    candidateTermSets.push(primarySource.slice(0, 3));
  } else if (combinedTokens.length > primarySource.length) {
    candidateTermSets.push(combinedTokens.slice(0, 3));
  }

  const queries = [];
  const seenQueries = new Set();

  for (const termSet of candidateTermSets) {
    const safeTerms = termSet.map(sanitizeSearchTerm).filter(Boolean);
    if (safeTerms.length === 0) continue;
    const termPart = safeTerms.join(' ');
    const fullQuery = `${qualifierStr} ${termPart}`.trim();
    if (!seenQueries.has(fullQuery)) {
      seenQueries.add(fullQuery);
      queries.push({
        q: fullQuery,
        terms: safeTerms,
        label: termPart
      });
    }
    if (queries.length >= maxQueries) break;
  }

  const githubSearchUrl = queries.length > 0
    ? `https://github.com/search?q=${encodeURIComponent(queries[0].q)}&type=issues`
    : null;

  return {
    queries,
    qualifiers,
    githubSearchUrl,
    tokens: combinedTokens
  };
}

function buildTermVector(tokens, weight = 1, target = new Map()) {
  for (const token of tokens) {
    target.set(token, (target.get(token) || 0) + weight);
  }
  return target;
}

function cosineSimilarity(vecA, vecB) {
  let dot = 0;
  let magA = 0;
  let magB = 0;

  for (const [, v] of vecA) magA += v * v;
  for (const [, v] of vecB) magB += v * v;
  if (magA === 0 || magB === 0) return 0;

  const [smaller, larger] = vecA.size <= vecB.size ? [vecA, vecB] : [vecB, vecA];
  for (const [term, valA] of smaller) {
    const valB = larger.get(term);
    if (valB !== undefined) {
      dot += valA * valB;
    }
  }
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

export function classifyMatchLabel(score) {
  if (score >= 0.45) return 'Strong textual similarity';
  if (score >= 0.22) return 'Related wording';
  if (score > 0) return 'Weak textual overlap';
  return 'Keyword match';
}

export function rankCandidates(items, { title = '', description = '' }) {
  const queryTitleTokens = tokenize(title);
  const queryDescTokens = tokenize(description);
  const queryVec = buildTermVector(queryTitleTokens, 3);
  buildTermVector(queryDescTokens, 1, queryVec);

  const queryTermsSet = new Set([...queryTitleTokens, ...queryDescTokens]);

  const scored = items.map((item) => {
    const itemTitleTokens = tokenize(item.title || '');
    const itemBodyTokens = tokenize((item.body || '').slice(0, 3000));

    const itemTitleVec = buildTermVector(itemTitleTokens, 3);
    const itemFullVec = buildTermVector(itemTitleTokens, 3);
    buildTermVector(itemBodyTokens, 1, itemFullVec);

    const titleSim = cosineSimilarity(queryVec, itemTitleVec);
    const fullSim = cosineSimilarity(queryVec, itemFullVec);
    const score = Number((0.62 * titleSim + 0.38 * fullSim).toFixed(4));

    const itemTermSet = new Set([...itemTitleTokens, ...itemBodyTokens]);
    const matchedTerms = [];
    for (const term of queryTermsSet) {
      if (itemTermSet.has(term) && !matchedTerms.includes(term)) {
        matchedTerms.push(term);
      }
      if (matchedTerms.length >= 6) break;
    }

    return {
      ...item,
      score,
      matchLabel: classifyMatchLabel(score),
      matchedTerms
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const dateA = a.updated_at || '';
    const dateB = b.updated_at || '';
    if (dateB !== dateA) return dateB.localeCompare(dateA);
    const repoCmp = (a.repository || '').localeCompare(b.repository || '');
    if (repoCmp !== 0) return repoCmp;
    return (a.number || 0) - (b.number || 0);
  });

  return scored;
}
