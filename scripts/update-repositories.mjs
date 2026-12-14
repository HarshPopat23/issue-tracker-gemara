import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUTPUT_PATH = path.join(ROOT, 'data', 'repositories.json');
const ORG = 'gemaraproj';
const DEFAULT_REPO = 'gemaraproj/gemara';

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

export function normalizeRepository(raw) {
  return {
    full_name: String(raw.full_name),
    name: String(raw.name),
    description: raw.description ? String(raw.description) : '',
    archived: Boolean(raw.archived),
    has_issues: Boolean(raw.has_issues),
    open_issues_count: Number(raw.open_issues_count || 0),
    stargazers_count: Number(raw.stargazers_count || 0),
    pushed_at: raw.pushed_at ? String(raw.pushed_at) : ''
  };
}

async function fetchAllOrgRepos() {
  const perPage = 100;
  let page = 1;
  const all = [];
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'gemara-issue-check-snapshot'
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }

  while (true) {
    const url = `https://api.github.com/orgs/${ORG}/repos?type=public&per_page=${perPage}&page=${page}`;
    const res = await fetch(url, { headers });
    if (!res.ok) {
      throw new Error(`GitHub API returned ${res.status} ${res.statusText}`);
    }
    const items = await res.json();
    if (!Array.isArray(items)) {
      throw new Error('Unexpected non-array response from GitHub API');
    }
    all.push(...items.map(normalizeRepository));
    const linkHeader = res.headers.get('link') || '';
    const hasNext = /rel="next"/.test(linkHeader);
    if (!hasNext && items.length < perPage) break;
    if (items.length === 0) break;
    page += 1;
  }

  return sortRepositories(all);
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const repositories = await fetchAllOrgRepos();
  const payload = {
    organization: ORG,
    default_repository: DEFAULT_REPO,
    generated_at: new Date().toISOString(),
    count: repositories.length,
    repositories
  };

  if (dryRun) {
    console.log(`Dry run: fetched ${payload.count} repositories at ${payload.generated_at}`);
    return;
  }

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${payload.count} repositories to ${OUTPUT_PATH} (${payload.generated_at})`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
