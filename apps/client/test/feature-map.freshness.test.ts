/**
 * Freshness guard for `.agents/skills/verify-kesoku-app/references/features/*.md`.
 *
 * Verifies that every `data-testid="..."`, every repo-relative source path,
 * every `watches:` glob, every `full_sweep_triggers:` glob, and every `@<feature>`
 * E2E tag documented in the Kesoku Feature Map matches real code in the repo.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { globToRegExp, loadFeatureRegistry, selectFeatures } from '../../../scripts/select-features.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const MAP_ROOT = resolve(REPO_ROOT, '.agents/skills/verify-kesoku-app');
const FEATURES_DIR = resolve(MAP_ROOT, 'references/features');
const E2E_DIR = resolve(REPO_ROOT, 'e2e');

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', 'test-results', 'playwright-report', 'android', 'ios']);

function walkFiles(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = resolve(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, acc);
    else acc.push(relative(REPO_ROOT, full).replace(/\\/g, '/'));
  }
  return acc;
}

const ALL_REPO_FILES = walkFiles(REPO_ROOT);
const RUNTIME_SRC_FILES = [
  ...walkFiles(resolve(REPO_ROOT, 'apps/client/src')),
  ...walkFiles(resolve(REPO_ROOT, 'packages/ui/src')),
  ...walkFiles(resolve(REPO_ROOT, 'packages/hud/src')),
].filter((f) => /\.(?:tsx?|css)$/.test(f) && !/\.test\.tsx?$|\/__tests__\//.test(f));

const RUNTIME_CORPUS = RUNTIME_SRC_FILES.map((f) => readFileSync(resolve(REPO_ROOT, f), 'utf8')).join('\n');
const E2E_CORPUS = walkFiles(E2E_DIR)
  .filter((f) => f.endsWith('.spec.ts'))
  .map((f) => readFileSync(resolve(REPO_ROOT, f), 'utf8'))
  .join('\n');

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasTestIdInSource(documentedId: string): boolean {
  if (documentedId.includes('<')) {
    const prefix = documentedId.slice(0, documentedId.indexOf('<'));
    if (!prefix) return false;
    const re = new RegExp(`data-testid=\\{[^\\n}]*\`${escapeRegExp(prefix)}\\$\\{`);
    return re.test(RUNTIME_CORPUS);
  }
  const exactRe = new RegExp(`(?:data-testid|testId)=["']${escapeRegExp(documentedId)}["']`);
  return exactRe.test(RUNTIME_CORPUS);
}

describe('Kesoku Feature Map freshness', () => {
  it('has SKILL.md, README.md, and all 4 concise (<= 80 lines) feature maps', () => {
    expect(existsSync(resolve(MAP_ROOT, 'SKILL.md'))).toBe(true);
    expect(existsSync(resolve(MAP_ROOT, 'references/README.md'))).toBe(true);

    const files = readdirSync(FEATURES_DIR)
      .filter((f) => f.endsWith('.md'))
      .sort();
    expect(files).toEqual([
      'chat-timeline-and-media.md',
      'hud-drawer-and-modals.md',
      'session-navigation.md',
      'settings-theme-and-auth.md',
    ]);

    for (const file of files) {
      const content = readFileSync(resolve(FEATURES_DIR, file), 'utf8');
      const lineCount = content.trimEnd().split(/\r?\n/).length;
      expect(lineCount, `${file} exceeds 80 lines (${lineCount})`).toBeLessThanOrEqual(80);
    }
  });

  it('every full_sweep_triggers and feature watches glob matches at least one real file', () => {
    const registry = loadFeatureRegistry(REPO_ROOT);
    expect(registry.fullSweepTriggers.length).toBeGreaterThan(0);

    for (const trig of registry.fullSweepTriggers) {
      const re = globToRegExp(trig.glob);
      const matches = ALL_REPO_FILES.filter((f) => re.test(f));
      expect(matches.length, `full_sweep_trigger "${trig.glob}" matches no files`).toBeGreaterThan(0);
    }

    for (const feat of registry.features) {
      expect(feat.watches.length, `${feat.feature} has empty watches`).toBeGreaterThan(0);
      for (const glob of feat.watches) {
        const re = globToRegExp(glob);
        const matches = ALL_REPO_FILES.filter((f) => re.test(f));
        expect(matches.length, `${feat.feature} watch "${glob}" matches no files`).toBeGreaterThan(0);
      }
    }
  });

  it('every data-testid, source path, and @feature E2E tag documented in features/*.md exists', () => {
    const registry = loadFeatureRegistry(REPO_ROOT);
    const files = readdirSync(FEATURES_DIR)
      .filter((f) => f.endsWith('.md'))
      .sort();

    const missingTestIds: string[] = [];
    const missingPaths: string[] = [];

    for (const file of files) {
      const content = readFileSync(resolve(FEATURES_DIR, file), 'utf8');

      for (const match of content.matchAll(/data-testid=(?:"([^"]+)"|'([^']+)'|`([^`]+)`)/g)) {
        const testId = (match[1] ?? match[2] ?? match[3])!;
        if (!hasTestIdInSource(testId)) {
          missingTestIds.push(`${file}: data-testid="${testId}"`);
        }
      }

      const pathMatches = content.matchAll(
        /(?:^|[\s(`[(])((?:apps|packages|e2e|scripts)\/[A-Za-z0-9._/-]+\.(?:tsx?|css|mjs|json))(?=$|[\s)`\],;:])/gm,
      );
      for (const match of pathMatches) {
        const relPath = match[1]!;
        if (!existsSync(resolve(REPO_ROOT, relPath))) {
          missingPaths.push(`${file}: ${relPath}`);
        }
      }
    }

    expect(missingTestIds, 'stale data-testid entries in feature maps').toEqual([]);
    expect(missingPaths, 'stale source paths in feature maps').toEqual([]);
    expect(hasTestIdInSource('definitely-stale-testid')).toBe(false);

    for (const feat of registry.features) {
      expect(E2E_CORPUS, `E2E suite missing @${feat.feature} tag`).toContain(`@${feat.feature}`);
    }
  });

  it('traces shared modules, full-sweep triggers, E2E specs, and unit tests accurately', () => {
    const scrollBlast = selectFeatures({
      rootDir: REPO_ROOT,
      files: ['apps/client/src/lib/scrollMemory.ts'],
    });
    expect(scrollBlast.mode).toBe('scoped');
    expect(scrollBlast.features).toContain('session-navigation');
    expect(scrollBlast.features).toContain('chat-timeline-and-media');

    const rulesModalBlast = selectFeatures({
      rootDir: REPO_ROOT,
      files: ['apps/client/src/features/rules/HouseRulesModal.tsx'],
    });
    expect(rulesModalBlast.mode).toBe('scoped');
    expect(rulesModalBlast.features).toEqual(['hud-drawer-and-modals']);

    for (const fullFile of [
      'packages/protocol/src/events.ts',
      'apps/client/src/app/Shell.tsx',
      'apps/client/src/lib/store.ts',
      'playwright.config.ts',
      'e2e/mock-relay.mjs',
      'e2e/helpers/kesoku.ts',
    ]) {
      const res = selectFeatures({ rootDir: REPO_ROOT, files: [fullFile] });
      expect(res.mode, `${fullFile} should trigger full sweep`).toBe('full');
      expect(res.features).toHaveLength(4);
    }

    const unitRes = selectFeatures({
      rootDir: REPO_ROOT,
      files: ['apps/client/test/i18n.test.tsx'],
    });
    expect(unitRes.mode).toBe('none');
    expect(unitRes.features).toEqual([]);

    expect(selectFeatures({ rootDir: REPO_ROOT, files: ['e2e/session-navigation.spec.ts'] }).features).toEqual([
      'session-navigation',
    ]);
  });
});
