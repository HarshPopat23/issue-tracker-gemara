import {
  AuthError,
  GitHubApiError,
  NotFoundError,
  RateLimitError,
  ValidationError,
  discoverRepositories,
  fetchExactItem,
  isSafeGitHubHtmlUrl,
  searchGitHub,
  sortRepositories
} from './github.js';
import {
  buildSearchQueries,
  parseExactReference,
  rankCandidates
} from './search.js';
import {
  MemoryCache,
  buildCacheKey,
  isValidScope,
  loadCachedRepositories,
  loadPreferences,
  saveCachedRepositories,
  savePreferences,
  validateRepositorySnapshot
} from './storage.js';

const ORG = 'gemaraproj';
const DEFAULT_REPO = `${ORG}/gemara`;
const DEFAULT_SCOPE = `repo:${DEFAULT_REPO}`;
const PAGE_SIZE = 10;
const TITLE_MAX = 300;
const DESC_MAX = 4000;

const els = {
  form: document.getElementById('searchForm'),
  issueInput: document.getElementById('issueInput'),
  descInput: document.getElementById('descInput'),
  issueError: document.getElementById('issueError'),
  descError: document.getElementById('descError'),
  checkBtn: document.getElementById('checkBtn'),
  clearBtn: document.getElementById('clearBtn'),
  shortcutHint: document.getElementById('shortcutHint'),
  status: document.getElementById('status'),
  repoPicker: document.getElementById('repoPicker'),
  repoPickerTrigger: document.getElementById('repoPickerTrigger'),
  repoPickerValue: document.getElementById('repoPickerValue'),
  repoPickerPanel: document.getElementById('repoPickerPanel'),
  repoFilterInput: document.getElementById('repoFilterInput'),
  repoOptionsList: document.getElementById('repoOptionsList'),
  repoMeta: document.getElementById('repoMeta'),
  archivedScopeNotice: document.getElementById('archivedScopeNotice'),
  resultsSection: document.getElementById('resultsSection'),
  resultsHeading: document.getElementById('resultsHeading'),
  resultsSubheading: document.getElementById('resultsSubheading'),
  resultsList: document.getElementById('resultsList'),
  showMoreWrap: document.getElementById('showMoreWrap'),
  showMoreBtn: document.getElementById('showMoreBtn'),
  searchDetails: document.getElementById('searchDetails'),
  searchDetailsBody: document.getElementById('searchDetailsBody'),
  tokenInput: document.getElementById('tokenInput'),
  tokenApplyBtn: document.getElementById('tokenApplyBtn'),
  tokenForgetBtn: document.getElementById('tokenForgetBtn'),
  tokenStatus: document.getElementById('tokenStatus')
};

const state = {
  repositories: [],
  scope: DEFAULT_SCOPE,
  type: 'all',
  stateFilter: 'all',
  inMemoryToken: '',
  activeController: null,
  operationId: 0,
  isPending: false,
  lastRequestSignature: '',
  allResults: [],
  visibleCount: PAGE_SIZE,
  cache: new MemoryCache({ maxEntries: 50, ttlMs: 5 * 60 * 1000 })
};

function isMacPlatform() {
  return /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');
}

function setStatus(message, tone = 'neutral') {
  els.status.textContent = message;
  els.status.dataset.tone = tone;
}

function setFieldError(inputEl, errorEl, message) {
  if (message) {
    inputEl.setAttribute('aria-invalid', 'true');
    errorEl.textContent = message;
    errorEl.hidden = false;
  } else {
    inputEl.removeAttribute('aria-invalid');
    errorEl.textContent = '';
    errorEl.hidden = true;
  }
}

function setPending(pending) {
  state.isPending = pending;
  els.checkBtn.disabled = pending;
  els.checkBtn.setAttribute('aria-busy', pending ? 'true' : 'false');
}

function cancelInFlight() {
  state.operationId += 1;
  if (state.activeController) {
    state.activeController.abort();
    state.activeController = null;
  }
  state.lastRequestSignature = '';
  setPending(false);
}

function clearResults() {
  state.allResults = [];
  state.visibleCount = PAGE_SIZE;
  els.resultsList.replaceChildren();
  els.searchDetailsBody.replaceChildren();
  els.showMoreWrap.hidden = true;
  els.resultsSection.hidden = true;
}

function updateScopeDisplay() {
  if (state.scope === `org:${ORG}`) {
    els.repoPickerValue.textContent = `All ${ORG} repositories`;
    els.archivedScopeNotice.hidden = false;
  } else {
    els.repoPickerValue.textContent = state.scope.replace(/^repo:/, '');
    els.archivedScopeNotice.hidden = true;
  }
}

function renderRepoOptions(filterText = '') {
  const query = filterText.trim().toLowerCase();
  const fragment = document.createDocumentFragment();

  const addOption = ({ value, label, archived = false, hasIssues = true }) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'picker-option';
    btn.setAttribute('role', 'option');
    btn.dataset.value = value;
    btn.setAttribute('aria-selected', state.scope === value ? 'true' : 'false');

    const nameSpan = document.createElement('span');
    nameSpan.className = 'picker-option-name mono';
    nameSpan.textContent = label;
    btn.appendChild(nameSpan);

    if (archived || !hasIssues) {
      const badges = document.createElement('span');
      badges.className = 'picker-badges';
      if (archived) {
        const tag = document.createElement('span');
        tag.className = 'repo-tag';
        tag.textContent = 'Archived';
        badges.appendChild(tag);
      }
      if (!hasIssues) {
        const tag = document.createElement('span');
        tag.className = 'repo-tag';
        tag.textContent = 'PRs only';
        badges.appendChild(tag);
      }
      btn.appendChild(badges);
    }

    btn.addEventListener('click', () => {
      selectScope(value);
      closePicker();
      els.repoPickerTrigger.focus();
    });

    fragment.appendChild(btn);
  };

  if (!query || 'all repositories'.includes(query) || ORG.includes(query)) {
    addOption({ value: `org:${ORG}`, label: `All ${ORG} repositories` });
  }

  for (const repo of state.repositories) {
    const matches =
      !query ||
      repo.full_name.toLowerCase().includes(query) ||
      repo.description.toLowerCase().includes(query);
    if (!matches) continue;
    addOption({
      value: `repo:${repo.full_name}`,
      label: repo.full_name,
      archived: repo.archived,
      hasIssues: repo.has_issues
    });
  }

  if (fragment.childElementCount === 0) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.style.padding = '0.6rem';
    empty.textContent = 'No matching repositories.';
    fragment.appendChild(empty);
  }

  els.repoOptionsList.replaceChildren(fragment);
}

function selectScope(nextScope) {
  const valid = isValidScope(nextScope, state.repositories) ? nextScope : DEFAULT_SCOPE;
  if (valid === state.scope) return;
  state.scope = valid;
  savePreferences({ scope: state.scope, type: state.type, state: state.stateFilter }, state.repositories);
  updateScopeDisplay();
  renderRepoOptions(els.repoFilterInput.value);
  cancelInFlight();
  clearResults();
  setStatus('Scope updated. Run Check to search this scope.');
}

function openPicker() {
  els.repoPickerPanel.hidden = false;
  els.repoPickerTrigger.setAttribute('aria-expanded', 'true');
  renderRepoOptions(els.repoFilterInput.value);
  els.repoFilterInput.focus();
}

function closePicker() {
  if (els.repoPickerPanel.hidden) return;
  els.repoPickerPanel.hidden = true;
  els.repoPickerTrigger.setAttribute('aria-expanded', 'false');
}

function createPlainExcerpt(body, maxLen = 200) {
  const clean = String(body || '')
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_~|-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean) return 'No description provided.';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function formatStateBadge(item) {
  if (item.isPullRequest) {
    if (item.merged === true) {
      return { text: 'Merged PR', cls: 'state-badge--merged' };
    }
    if (item.state === 'closed') {
      return { text: 'Closed PR', cls: 'state-badge--closed' };
    }
    if (item.draft === true) {
      return { text: 'Draft PR', cls: 'state-badge--draft' };
    }
    return { text: 'Open PR', cls: 'state-badge--open' };
  }
  return item.state === 'closed'
    ? { text: 'Closed Issue', cls: 'state-badge--closed' }
    : { text: 'Open Issue', cls: 'state-badge--open' };
}

function formatDate(iso) {
  if (!iso) return 'unknown date';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'unknown date';
  return d.toISOString().slice(0, 10);
}

function renderCard(item, { isExact = false } = {}) {
  const li = document.createElement('li');
  li.className = 'result-card';

  const top = document.createElement('div');
  top.className = 'card-top';

  const refGroup = document.createElement('div');
  refGroup.className = 'card-ref-group';

  const badgeInfo = formatStateBadge(item);
  const badge = document.createElement('span');
  badge.className = `state-badge ${badgeInfo.cls}`;
  badge.textContent = badgeInfo.text;
  refGroup.appendChild(badge);

  const repoSpan = document.createElement('span');
  repoSpan.className = 'card-repo mono';
  repoSpan.textContent = `${item.repository || ORG} #${item.number}`;
  refGroup.appendChild(repoSpan);

  top.appendChild(refGroup);

  const matchSpan = document.createElement('span');
  matchSpan.className = 'card-match';
  if (isExact) {
    matchSpan.textContent = 'Exact reference lookup';
  } else {
    matchSpan.textContent = `${item.matchLabel} · rank ${item.score.toFixed(2)} (lexical score)`;
  }
  top.appendChild(matchSpan);
  li.appendChild(top);

  const titleHeading = document.createElement('h3');
  titleHeading.className = 'card-title';
  const safeUrl = isSafeGitHubHtmlUrl(item.html_url);
  if (safeUrl) {
    const link = document.createElement('a');
    link.href = item.html_url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = item.title;
    titleHeading.appendChild(link);
  } else {
    titleHeading.textContent = item.title;
  }
  li.appendChild(titleHeading);

  const excerpt = document.createElement('p');
  excerpt.className = 'card-excerpt';
  excerpt.textContent = createPlainExcerpt(item.body);
  li.appendChild(excerpt);

  if (!isExact && Array.isArray(item.matchedTerms) && item.matchedTerms.length > 0) {
    const why = document.createElement('p');
    why.className = 'card-why';
    why.textContent = `Why this matched: shared terms ${item.matchedTerms.join(', ')}`;
    li.appendChild(why);
  }

  if (Array.isArray(item.labels) && item.labels.length > 0) {
    const labelsWrap = document.createElement('div');
    labelsWrap.className = 'card-labels';
    for (const label of item.labels.slice(0, 8)) {
      const chip = document.createElement('span');
      chip.className = 'label-chip';
      chip.textContent = label.name;
      labelsWrap.appendChild(chip);
    }
    li.appendChild(labelsWrap);
  }

  const meta = document.createElement('div');
  meta.className = 'card-meta';

  const authorDate = document.createElement('span');
  authorDate.textContent = `by ${item.author} · updated ${formatDate(item.updated_at)}`;
  meta.appendChild(authorDate);

  if (safeUrl) {
    const ghLink = document.createElement('a');
    ghLink.className = 'card-gh-link';
    ghLink.href = item.html_url;
    ghLink.target = '_blank';
    ghLink.rel = 'noopener noreferrer';
    ghLink.textContent = 'View on GitHub ↗';
    meta.appendChild(ghLink);
  }

  li.appendChild(meta);
  return li;
}

function renderResultsSlice({ isExact = false } = {}) {
  const slice = state.allResults.slice(0, state.visibleCount);
  const frag = document.createDocumentFragment();
  for (const item of slice) {
    frag.appendChild(renderCard(item, { isExact }));
  }
  els.resultsList.replaceChildren(frag);
  els.showMoreWrap.hidden = state.visibleCount >= state.allResults.length;
}

function renderSearchDetails({ queries = [], executedQueries = [], incompleteResults = false, cached = false, githubSearchUrl = null, isExact = false }) {
  const frag = document.createDocumentFragment();

  const summaryLine = document.createElement('p');
  summaryLine.style.margin = '0';
  if (isExact) {
    summaryLine.textContent = `Exact item lookup${cached ? ' (served from in-memory cache)' : ''}.`;
  } else {
    summaryLine.textContent = `Executed ${executedQueries.length || queries.length} of 3 max GitHub search requests${cached ? ' (served from in-memory cache)' : ''}.`;
  }
  frag.appendChild(summaryLine);

  if (incompleteResults) {
    const inc = document.createElement('p');
    inc.style.margin = '0';
    inc.textContent = 'GitHub flagged incomplete_results=true (timeout or partial index); some matching reports may be omitted.';
    frag.appendChild(inc);
  }

  for (const qObj of queries) {
    const p = document.createElement('p');
    p.className = 'details-query mono';
    p.textContent = qObj.q;
    frag.appendChild(p);
  }

  if (githubSearchUrl && githubSearchUrl.startsWith('https://github.com/search?')) {
    const link = document.createElement('a');
    link.href = githubSearchUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.className = 'card-gh-link';
    link.textContent = 'Continue search on GitHub ↗';
    frag.appendChild(link);
  }

  els.searchDetailsBody.replaceChildren(frag);
}

function formatErrorMessage(err) {
  if (err instanceof RateLimitError) {
    const parts = ['GitHub API rate limit reached.'];
    if (err.retryAfterSeconds) {
      parts.push(`Retry in about ${err.retryAfterSeconds}s.`);
    } else if (err.resetAtMs && err.resetAtMs > Date.now()) {
      const secs = Math.max(1, Math.ceil((err.resetAtMs - Date.now()) / 1000));
      parts.push(`Limit resets in about ${secs}s.`);
    }
    if (!state.inMemoryToken) {
      parts.push('You can wait or add an optional read-only GitHub token below.');
    }
    return parts.join(' ');
  }
  if (err instanceof AuthError) {
    return err.status === 401
      ? 'GitHub rejected the token (401 Unauthorized). Click "Forget token" or enter a valid token.'
      : 'GitHub denied access (403 Forbidden). Check token permissions or rate limits.';
  }
  if (err instanceof NotFoundError) {
    return 'No matching issue or pull request was found at that repository and number (404).';
  }
  if (err instanceof ValidationError) {
    return `GitHub rejected the search query: ${err.message}`;
  }
  if (err instanceof GitHubApiError) {
    return err.message;
  }
  return 'Unexpected error while searching GitHub.';
}

async function handleSearchSubmit(event) {
  event?.preventDefault();
  setFieldError(els.issueInput, els.issueError, '');
  setFieldError(els.descInput, els.descError, '');

  const title = els.issueInput.value.trim();
  const description = els.descInput.value.trim();

  if (title.length > TITLE_MAX) {
    setFieldError(els.issueInput, els.issueError, `Keep the primary field under ${TITLE_MAX} characters.`);
    return;
  }
  if (description.length > DESC_MAX) {
    setFieldError(els.descInput, els.descError, `Keep the description under ${DESC_MAX} characters.`);
    return;
  }
  if (!title && !description) {
    setStatus('Enter an issue title, description, #number, or GitHub URL first.', 'warn');
    return;
  }

  const ref = title ? parseExactReference(title, state.scope) : { kind: 'text' };

  if (ref.kind === 'ambiguous_number' || ref.kind === 'invalid_reference') {
    cancelInFlight();
    clearResults();
    setStatus(ref.message, 'warn');
    setFieldError(els.issueInput, els.issueError, ref.message);
    return;
  }

  const authMode = state.inMemoryToken ? 'token' : 'anon';
  const requestSignature = JSON.stringify([state.scope, state.type, state.stateFilter, title, description, authMode]);
  if (state.isPending && state.lastRequestSignature === requestSignature) {
    return;
  }

  cancelInFlight();
  const myOpId = state.operationId;
  const controller = new AbortController();
  state.activeController = controller;
  state.lastRequestSignature = requestSignature;
  setPending(true);

  try {
    if (ref.kind === 'exact') {
      const cacheKey = buildCacheKey({
        kind: 'exact',
        scope: ref.repo,
        query: String(ref.number),
        type: ref.hintType || 'any',
        state: 'any',
        authMode
      });
      const cached = state.cache.get(cacheKey);
      let item = cached?.item || null;
      const fromCache = Boolean(cached);

      if (!item) {
        setStatus(`Looking up ${ref.repo} #${ref.number}…`);
        item = await fetchExactItem({
          repo: ref.repo,
          number: ref.number,
          hintType: ref.hintType,
          token: state.inMemoryToken,
          signal: controller.signal
        });
        if (myOpId !== state.operationId) return;
        state.cache.set(cacheKey, { item });
      }

      state.allResults = [item];
      state.visibleCount = PAGE_SIZE;
      els.resultsSection.hidden = false;
      els.resultsHeading.textContent = 'Potentially related reports';
      els.resultsSubheading.textContent =
        'Read these reports before opening a new issue. Closed reports may be fixed, declined, or superseded—check the discussion and contribution guidance.';
      renderResultsSlice({ isExact: true });
      renderSearchDetails({
        isExact: true,
        cached: fromCache,
        githubSearchUrl: isSafeGitHubHtmlUrl(item.html_url) ? item.html_url : null
      });
      setStatus(
        `Found ${item.repository} #${item.number}${fromCache ? ' (cached)' : ''}.`,
        'ok'
      );
      return;
    }

    const plan = buildSearchQueries({
      title,
      description,
      scope: state.scope,
      type: state.type,
      state: state.stateFilter,
      maxQueries: 3
    });

    if (plan.queries.length === 0) {
      clearResults();
      setStatus(
        'No searchable keywords were found (input appears to be punctuation or common stopwords only). Add technical terms like CUE, #AssessmentLog, reference-id, or a short error phrase.',
        'warn'
      );
      return;
    }

    const cacheKey = buildCacheKey({
      kind: 'search',
      scope: state.scope,
      query: plan.queries.map((q) => q.q).join(' || '),
      type: state.type,
      state: state.stateFilter,
      authMode
    });

    const cached = state.cache.get(cacheKey);
    let searchResult;
    const fromCache = Boolean(cached);

    if (cached) {
      searchResult = cached;
    } else {
      setStatus('Searching GitHub issues and pull requests…');
      searchResult = await searchGitHub({
        queries: plan.queries,
        token: state.inMemoryToken,
        signal: controller.signal
      });
      if (myOpId !== state.operationId) return;
      state.cache.set(cacheKey, searchResult);
    }

    const ranked = rankCandidates(searchResult.items, { title, description });
    state.allResults = ranked;
    state.visibleCount = PAGE_SIZE;
    els.resultsSection.hidden = false;

    if (ranked.length === 0) {
      els.resultsHeading.textContent = 'No strong textual matches in the retrieved results';
      els.resultsSubheading.textContent =
        'No matching reports appeared in the retrieved GitHub search results. Try broader keywords, check all repositories, or continue your search on GitHub.';
      setStatus(
        `No strong textual matches found${searchResult.incompleteResults ? ' (GitHub reported incomplete results)' : ''}.`,
        'neutral'
      );
    } else {
      const hasStrongOrRelated = ranked.some((r) => r.score >= 0.22);
      els.resultsHeading.textContent = hasStrongOrRelated
        ? 'Potentially related reports'
        : 'No strong textual matches in the retrieved results';
      els.resultsSubheading.textContent =
        'Read these reports before opening a new issue. Closed reports may be fixed, declined, or superseded—read the discussion and repository contribution guidance.';
      setStatus(
        `Retrieved ${ranked.length} unique report${ranked.length === 1 ? '' : 's'}${fromCache ? ' (cached)' : ''}${searchResult.incompleteResults ? ' · incomplete results' : ''}.`,
        'ok'
      );
    }

    renderResultsSlice({ isExact: false });
    renderSearchDetails({
      queries: plan.queries,
      executedQueries: searchResult.executedQueries,
      incompleteResults: searchResult.incompleteResults,
      cached: fromCache,
      githubSearchUrl: plan.githubSearchUrl
    });
  } catch (err) {
    if (err?.name === 'AbortError' || myOpId !== state.operationId) {
      return;
    }
    clearResults();
    setStatus(formatErrorMessage(err), 'error');
  } finally {
    if (myOpId === state.operationId) {
      state.activeController = null;
      state.lastRequestSignature = '';
      setPending(false);
    }
  }
}

async function initRepositories() {
  let fallbackSnapshot = null;
  try {
    const res = await fetch('data/repositories.json');
    if (res.ok) {
      const raw = await res.json();
      fallbackSnapshot = validateRepositorySnapshot(raw);
    }
  } catch {
    // Fallback file unavailable
  }

  const cached = loadCachedRepositories();
  if (cached) {
    state.repositories = sortRepositories(cached.repositories);
    const prefs = loadPreferences(state.repositories);
    state.scope = prefs.scope;
    state.type = prefs.type;
    state.stateFilter = prefs.state;
    applyFilterRadios();
    updateScopeDisplay();
    els.repoMeta.textContent = `${state.repositories.length} repos · cached`;
    return;
  }

  if (fallbackSnapshot) {
    state.repositories = sortRepositories(fallbackSnapshot.repositories);
    const prefs = loadPreferences(state.repositories);
    state.scope = prefs.scope;
    state.type = prefs.type;
    state.stateFilter = prefs.state;
    applyFilterRadios();
    updateScopeDisplay();
  }

  try {
    const liveRepos = await discoverRepositories({ token: state.inMemoryToken });
    if (liveRepos.length > 0) {
      state.repositories = liveRepos;
      saveCachedRepositories({
        organization: ORG,
        generated_at: new Date().toISOString(),
        count: liveRepos.length,
        repositories: liveRepos
      });
      if (!isValidScope(state.scope, state.repositories)) {
        state.scope = DEFAULT_SCOPE;
        savePreferences({ scope: state.scope, type: state.type, state: state.stateFilter }, state.repositories);
      }
      updateScopeDisplay();
      els.repoMeta.textContent = `${state.repositories.length} repos · live`;
      return;
    }
  } catch {
    // Fall back to bundled snapshot
  }

  if (state.repositories.length > 0) {
    const dateLabel = fallbackSnapshot?.generated_at ? fallbackSnapshot.generated_at.slice(0, 10) : 'snapshot';
    els.repoMeta.textContent = `${state.repositories.length} repos · fallback (${dateLabel})`;
  } else {
    state.repositories = [
      { full_name: DEFAULT_REPO, name: 'gemara', description: '', archived: false, has_issues: true }
    ];
    updateScopeDisplay();
    els.repoMeta.textContent = 'Default repository only (discovery unavailable)';
  }
}

function applyFilterRadios() {
  for (const radio of document.querySelectorAll('input[name="typeFilter"]')) {
    radio.checked = radio.value === state.type;
  }
  for (const radio of document.querySelectorAll('input[name="stateFilter"]')) {
    radio.checked = radio.value === state.stateFilter;
  }
}

function wireEvents() {
  els.shortcutHint.textContent = isMacPlatform() ? '⌘↵' : 'Ctrl+↵';

  els.form.addEventListener('submit', handleSearchSubmit);

  const handleShortcut = (e) => {
    if (e.isComposing) return;
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      handleSearchSubmit();
    }
  };
  els.issueInput.addEventListener('keydown', handleShortcut);
  els.descInput.addEventListener('keydown', handleShortcut);

  els.issueInput.addEventListener('input', () => {
    if (els.issueInput.value.length <= TITLE_MAX) {
      setFieldError(els.issueInput, els.issueError, '');
    }
  });
  els.descInput.addEventListener('input', () => {
    if (els.descInput.value.length <= DESC_MAX) {
      setFieldError(els.descInput, els.descError, '');
    }
  });

  els.clearBtn.addEventListener('click', () => {
    cancelInFlight();
    els.issueInput.value = '';
    els.descInput.value = '';
    setFieldError(els.issueInput, els.issueError, '');
    setFieldError(els.descInput, els.descError, '');
    clearResults();
    setStatus('Cleared. Enter a title, description, #number, or GitHub URL to search.');
    els.issueInput.focus();
  });

  for (const radio of document.querySelectorAll('input[name="typeFilter"]')) {
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      state.type = radio.value;
      savePreferences({ scope: state.scope, type: state.type, state: state.stateFilter }, state.repositories);
      cancelInFlight();
      clearResults();
      setStatus('Type filter updated. Run Check to search.');
    });
  }

  for (const radio of document.querySelectorAll('input[name="stateFilter"]')) {
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      state.stateFilter = radio.value;
      savePreferences({ scope: state.scope, type: state.type, state: state.stateFilter }, state.repositories);
      cancelInFlight();
      clearResults();
      setStatus('State filter updated. Run Check to search.');
    });
  }

  els.showMoreBtn.addEventListener('click', () => {
    state.visibleCount += PAGE_SIZE;
    renderResultsSlice({ isExact: false });
  });

  // Repository picker interactions
  els.repoPickerTrigger.addEventListener('click', () => {
    if (els.repoPickerPanel.hidden) {
      openPicker();
    } else {
      closePicker();
    }
  });

  els.repoFilterInput.addEventListener('input', () => {
    renderRepoOptions(els.repoFilterInput.value);
  });

  els.repoPickerPanel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closePicker();
      els.repoPickerTrigger.focus();
      return;
    }
    const options = Array.from(els.repoOptionsList.querySelectorAll('.picker-option'));
    if (options.length === 0) return;
    const idx = options.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = idx < options.length - 1 ? options[idx + 1] : options[0];
      next.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = idx > 0 ? options[idx - 1] : options[options.length - 1];
      prev.focus();
    }
  });

  document.addEventListener('click', (e) => {
    if (!els.repoPicker.contains(e.target)) {
      closePicker();
    }
  });

  // Token management (memory only)
  els.tokenApplyBtn.addEventListener('click', () => {
    const val = els.tokenInput.value.trim();
    if (!val) {
      els.tokenStatus.textContent = 'Enter a token first, or leave empty for anonymous mode.';
      return;
    }
    state.inMemoryToken = val;
    els.tokenInput.value = '';
    state.cache.clear();
    els.tokenStatus.textContent = 'Using in-memory token for this tab session (not persisted).';
  });

  els.tokenForgetBtn.addEventListener('click', () => {
    state.inMemoryToken = '';
    els.tokenInput.value = '';
    cancelInFlight();
    state.cache.clear();
    els.tokenStatus.textContent = 'Token forgotten. Anonymous mode active.';
  });
}

wireEvents();
initRepositories();
