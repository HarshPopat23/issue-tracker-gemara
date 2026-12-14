import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createStaticServer } from '../scripts/serve.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ARTIFACT_DIR = process.env.SCREENSHOT_DIR || '';

const MOCK_REPOS = [
  {
    full_name: 'gemaraproj/gemara',
    name: 'gemara',
    description: 'Core Gemara CUE schemas and specifications',
    archived: false,
    has_issues: true,
    stargazers_count: 84
  },
  {
    full_name: 'gemaraproj/go-gemara',
    name: 'go-gemara',
    description: 'Go SDK for Gemara',
    archived: false,
    has_issues: true,
    stargazers_count: 7
  },
  {
    full_name: 'gemaraproj/archived-sample',
    name: 'archived-sample',
    description: 'Archived Gemara repository',
    archived: true,
    has_issues: true,
    stargazers_count: 15
  },
  {
    full_name: 'gemaraproj/prs-only-repo',
    name: 'prs-only-repo',
    description: 'Issues disabled',
    archived: false,
    has_issues: false,
    stargazers_count: 10
  }
];

async function runTests() {
  const server = createStaticServer(ROOT);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;

  const browser = await chromium.launch();
  let passed = 0;

  async function runCase(name, fn) {
    try {
      await fn();
      passed += 1;
      console.log(`PASS: ${name}`);
    } catch (err) {
      console.error(`FAIL: ${name}`);
      throw err;
    }
  }

  try {
    // 1. Default scope, repository picker, natural-language search (issues + PRs), keyboard submit, token memory-only
    await runCase('Default scope, repo picker, natural-language search, and token isolation', async () => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });
      const page = await context.newPage();
      const consoleErrors = [];
      page.on('pageerror', (e) => consoleErrors.push(e.message));

      let lastAuthHeader = '';
      await page.route('https://api.github.com/**', async (route) => {
        const url = route.request().url();
        lastAuthHeader = route.request().headers()['authorization'] || '';

        if (url.includes('/orgs/gemaraproj/repos')) {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(MOCK_REPOS)
          });
        }
        if (url.includes('/search/issues')) {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              total_count: 2,
              incomplete_results: false,
              items: [
                {
                  id: 1001,
                  number: 746,
                  repository_url: 'https://api.github.com/repos/gemaraproj/gemara',
                  html_url: 'https://github.com/gemaraproj/gemara/issues/746',
                  title: '#AssessmentLog rejects duplicate parameter-values in adherence',
                  body: 'Duplicate assessment-plans or parameter-values in #AssessmentLog.',
                  state: 'open',
                  user: { login: 'contributor1' },
                  updated_at: '2026-10-01T12:00:00Z',
                  labels: [{ name: 'bug', color: 'd73a4a' }]
                },
                {
                  id: 1002,
                  number: 750,
                  repository_url: 'https://api.github.com/repos/gemaraproj/gemara',
                  html_url: 'https://github.com/gemaraproj/gemara/pull/750',
                  title: 'fix(policy): reject duplicate assessment-plan IDs in adherence',
                  body: 'Fixes assessment-plans validation in CUE.',
                  state: 'closed',
                  pull_request: { merged_at: '2026-10-02T12:00:00Z' },
                  user: { login: 'maintainer1' },
                  updated_at: '2026-10-02T12:00:00Z',
                  labels: []
                }
              ]
            })
          });
        }
        return route.fulfill({ status: 404, body: '{}' });
      });

      await page.goto(baseUrl, { waitUntil: 'networkidle' });

      // Default scope is gemaraproj/gemara
      const scopeText = await page.locator('#repoPickerValue').textContent();
      assert.equal(scopeText?.trim(), 'gemaraproj/gemara');

      // Open picker and verify archived & PRs-only badges
      await page.click('#repoPickerTrigger');
      await page.fill('#repoFilterInput', 'archived');
      const archivedText = await page.locator('#repoOptionsList').textContent();
      assert.ok(archivedText?.includes('Archived'));
      await page.fill('#repoFilterInput', 'prs-only');
      const prsOnlyText = await page.locator('#repoOptionsList').textContent();
      assert.ok(prsOnlyText?.includes('PRs only'));
      await page.keyboard.press('Escape');

      // Natural language search with Ctrl+Enter (including #AssessmentLog as text)
      await page.fill('#issueInput', '#AssessmentLog parameter-values');
      await page.locator('#issueInput').press('Control+Enter');
      await page.waitForSelector('.result-card');

      const cards = await page.locator('.result-card').count();
      assert.equal(cards, 2);
      const heading = await page.locator('#resultsHeading').textContent();
      assert.equal(heading?.trim(), 'Potentially related reports');

      const resultsText = await page.locator('#resultsList').textContent();
      assert.ok(resultsText?.includes('Open Issue'));
      assert.ok(resultsText?.includes('Merged PR'));
      assert.ok(!/definitely a duplicate|duplicate confidence/i.test(resultsText || ''));

      if (ARTIFACT_DIR) {
        await fs.mkdir(ARTIFACT_DIR, { recursive: true });
        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'desktop-dark-results.png'), fullPage: true });
      }

      // Token addition/removal: never persisted to localStorage
      await page.locator('#tokenPanel summary').click();
      await page.fill('#tokenInput', 'github_pat_fake_test_value');
      await page.click('#tokenApplyBtn');
      const lsDump = await page.evaluate(() => JSON.stringify(localStorage));
      assert.ok(!lsDump.includes('github_pat_fake_test_value'));

      await page.fill('#issueInput', 'cue vet OCI digest');
      await page.click('#checkBtn');
      await page.waitForSelector('.result-card');
      assert.equal(lastAuthHeader, 'Bearer github_pat_fake_test_value');

      await page.click('#tokenForgetBtn');
      assert.equal(consoleErrors.length, 0);
      await context.close();
    });

    // 2. Exact issue/PR lookup, ambiguous org-wide number, empty & rate-limit states
    await runCase('Exact lookup, org-wide ambiguity, empty results, and rate-limit handling', async () => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
      const page = await context.newPage();

      let mode = 'exact-pr';
      await page.route('https://api.github.com/**', async (route) => {
        const url = route.request().url();
        if (url.includes('/orgs/gemaraproj/repos')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(MOCK_REPOS) });
        }
        if (url.endsWith('/repos/gemaraproj/gemara/issues/500')) {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              id: 500,
              number: 500,
              html_url: 'https://github.com/gemaraproj/gemara/pull/500',
              title: 'Closed unmerged PR',
              state: 'closed',
              pull_request: {},
              user: { login: 'dev' },
              labels: []
            })
          });
        }
        if (url.endsWith('/repos/gemaraproj/gemara/pulls/500')) {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ id: 500, number: 500, state: 'closed', merged: false, draft: false })
          });
        }
        if (url.includes('/search/issues')) {
          if (mode === 'empty') {
            return route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ total_count: 0, incomplete_results: false, items: [] })
            });
          }
          if (mode === 'rate-limit') {
            return route.fulfill({
              status: 429,
              headers: {
                'retry-after': '30',
                'access-control-expose-headers': 'Retry-After, X-RateLimit-Reset, X-RateLimit-Remaining'
              },
              contentType: 'application/json',
              body: JSON.stringify({ message: 'secondary rate limit' })
            });
          }
        }
        return route.fulfill({ status: 404, body: '{}' });
      });

      await page.goto(baseUrl, { waitUntil: 'networkidle' });

      // Exact closed unmerged PR
      await page.fill('#issueInput', '#500');
      await page.click('#checkBtn');
      await page.waitForSelector('.result-card');
      const cardText = await page.locator('.result-card').textContent();
      assert.ok(cardText?.includes('Closed PR'));
      assert.ok(!cardText?.includes('Merged PR'));

      // Switch to All org repos and test ambiguous bare number
      await page.click('#repoPickerTrigger');
      await page.locator('.picker-option[data-value="org:gemaraproj"]').click();
      await page.fill('#issueInput', '#754');
      await page.click('#checkBtn');
      const ambigStatus = await page.locator('#status').textContent();
      assert.ok(ambigStatus?.toLowerCase().includes('ambiguous'));

      // Empty results
      mode = 'empty';
      await page.fill('#issueInput', 'unmatched_keyword_xyz');
      await page.click('#checkBtn');
      await page.waitForFunction(() => document.querySelector('#resultsHeading')?.textContent?.includes('No strong textual matches'));

      // Rate limit
      mode = 'rate-limit';
      await page.fill('#issueInput', 'another_query_rate_limit');
      await page.click('#checkBtn');
      await page.waitForFunction(() => document.querySelector('#status')?.textContent?.includes('rate limit'));
      const rateStatus = await page.locator('#status').textContent();
      assert.ok(rateStatus?.includes('30s'));

      if (ARTIFACT_DIR) {
        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'desktop-light-ratelimit.png'), fullPage: true });
      }
      await context.close();
    });

    // 3. Stale request guard (clear during delayed request + new search superseding older one)
    await runCase('Clear and superseding searches prevent stale result rendering', async () => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();

      await page.route('https://api.github.com/**', async (route) => {
        const url = route.request().url();
        if (url.includes('/orgs/gemaraproj/repos')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(MOCK_REPOS) });
        }
        if (url.includes('slow_first')) {
          await new Promise((r) => setTimeout(r, 400));
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              total_count: 1,
              incomplete_results: false,
              items: [{
                id: 1, number: 1, repository_url: 'https://api.github.com/repos/gemaraproj/gemara',
                html_url: 'https://github.com/gemaraproj/gemara/issues/1',
                title: 'STALE_FIRST_RESULT', state: 'open', user: { login: 'a' }, labels: []
              }]
            })
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            total_count: 1,
            incomplete_results: false,
            items: [{
              id: 2, number: 2, repository_url: 'https://api.github.com/repos/gemaraproj/gemara',
              html_url: 'https://github.com/gemaraproj/gemara/issues/2',
              title: 'FRESH_SECOND_RESULT', state: 'open', user: { login: 'b' }, labels: []
            }]
          })
        });
      });

      await page.goto(baseUrl, { waitUntil: 'networkidle' });

      // Clear during delayed request
      await page.fill('#issueInput', 'slow_first');
      await page.click('#checkBtn');
      await page.click('#clearBtn');
      await page.waitForTimeout(500);
      assert.equal(await page.locator('.result-card').count(), 0);

      // Superseding search
      await page.fill('#issueInput', 'slow_first');
      await page.click('#checkBtn');
      await page.fill('#issueInput', 'fast_second');
      await page.click('#checkBtn');
      await page.waitForSelector('.result-card');
      await page.waitForTimeout(500);
      const listText = await page.locator('#resultsList').textContent();
      assert.ok(listText?.includes('FRESH_SECOND_RESULT'));
      assert.ok(!listText?.includes('STALE_FIRST_RESULT'));

      await context.close();
    });

    // 4. Mobile 360px overflow & focus-visible check
    await runCase('Mobile 360px layout has no horizontal overflow', async () => {
      const context = await browser.newContext({ viewport: { width: 360, height: 740 }, colorScheme: 'dark' });
      const page = await context.newPage();

      await page.route('https://api.github.com/**', async (route) => {
        if (route.request().url().includes('/orgs/gemaraproj/repos')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(MOCK_REPOS) });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ total_count: 0, items: [] }) });
      });

      await page.goto(baseUrl, { waitUntil: 'networkidle' });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      assert.equal(overflow, false, 'Expected no horizontal overflow at 360px');

      await page.keyboard.press('Tab');
      const activeTag = await page.evaluate(() => document.activeElement?.tagName);
      assert.ok(activeTag);

      if (ARTIFACT_DIR) {
        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'mobile-dark-360.png'), fullPage: true });
      }
      await context.close();
    });

    console.log(`All ${passed} Playwright integration suites passed.`);
  } finally {
    await browser.close();
    server.close();
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
