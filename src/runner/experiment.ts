/**
 * `pnpm experiment <config.json>`
 *
 * Builds one framework from several git refs or PRs, benchmarks each build,
 * and saves all runs as one experiment, `results/public/experiments/<name>.json`.
 * Each build is its own column, keyed `<framework>@<label>`.
 *
 * See `experiments/ember-example.json` for a config, and the README for
 * what each field does.
 *
 * All builds finish before the first bench, so a broken build stops the
 * experiment before any machine time goes to benchmarks.
 *
 * Deliberately does not import arg.ts (directly or via repo.ts): importing
 * it prints the runner's flag table for the flags of *this* process.
 */
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import * as clack from '@clack/prompts';
import { $ } from 'execa';

interface BuildConfig {
  /**
   * Names the result file and shows as the framework's variant
   * in the results app.
   */
  label: string;
  /** A branch, tag, or sha in `repo`. */
  ref?: string;
  /** Where this build's `ref` comes from, in place of the config's `repo`. */
  repo?: string;
  /** A PR link, or `owner/repo#number`. Its repo may differ from `repo`. */
  pr?: string;
  /**
   * Shell commands, run in order from the repo root after the build's
   * tarball is installed. Changes to `frameworks/<framework>` are undone
   * after the bench.
   */
  setup?: string[];
}

interface ExperimentConfig {
  name: string;
  framework: string;
  /** The repo that `ref` builds come from. */
  repo?: string;
  /** Shell commands, run in order in the checkout. The last one must leave a tarball. */
  build: string[];
  /** Where the tarball is, relative to the checkout. */
  tarball?: string;
  bench?: {
    benches?: string[];
    cpuThrottle?: number;
    count?: number;
    headless?: boolean;
    uncapped?: boolean;
    timeout?: number;
  };
  builds: BuildConfig[];
}

interface Source {
  repoUrl: string;
  refspec: string;
  pr?: { number: number; url: string };
}

const CACHE = path.resolve('.experiments');
const BUILD_CACHE = path.join(CACHE, 'builds');
const BUILD_TTL_MS = 2 * 24 * 60 * 60 * 1000;
const RESULTS_DIR = 'results/public/results';
const EXPERIMENTS_DIR = 'results/public/experiments';

const [, , configArg] = process.argv;

if (!configArg) {
  clack.log.error(`Usage: pnpm experiment <config.json>`);
  process.exit(1);
}

/**
 * `pnpm run` moves us to the package directory,
 * so relative paths from the user's shell need INIT_CWD to resolve.
 */
const configPath = path.resolve(
  process.env['INIT_CWD'] ?? process.cwd(),
  configArg,
);
const config: ExperimentConfig = JSON.parse(
  await fs.readFile(configPath, 'utf8'),
);

validate(config);

clack.intro(`Experiment "${config.name}" for ${config.framework}`);

await pruneExpiredBuilds();

const tarballs = new Map<string, string>();

for (const build of config.builds) {
  tarballs.set(build.label, await buildTarball(build));
}

const runs = [];

for (const build of config.builds) {
  runs.push({
    build,
    result: await benchmark(build, tarballs.get(build.label)!),
  });
}

const experimentFile = `${EXPERIMENTS_DIR}/${config.name}.json`;

await fs.writeFile(experimentFile, JSON.stringify(merge(runs), null, 2));

clack.outro(`Saved ${experimentFile}`);

function validate(config: ExperimentConfig) {
  assert(config.name, `The config needs a "name"`);
  assert(
    existsSync(path.join('frameworks', config.framework ?? '')),
    `No frameworks/${config.framework} folder for "framework"`,
  );
  assert(config.build?.length, `The config needs "build" commands`);
  assert(
    config.builds?.length,
    `The config needs at least one entry in "builds"`,
  );

  const labels = new Set<string>();

  for (const build of config.builds) {
    assert(build.label, `Every build needs a "label"`);
    assert(
      /^[\w.-]+$/.test(build.label),
      `Label "${build.label}" names a file: use letters, digits, ".", "-", or "_"`,
    );
    assert(!labels.has(build.label), `Label "${build.label}" is used twice`);
    assert(
      Boolean(build.ref) !== Boolean(build.pr),
      `Build "${build.label}" needs exactly one of "ref" or "pr"`,
    );
    assert(
      !build.ref || build.repo || config.repo,
      `Build "${build.label}" has a "ref", so it or the config needs a "repo"`,
    );

    labels.add(build.label);
  }
}

function sourceOf(build: BuildConfig): Source {
  if (build.ref) {
    return { repoUrl: (build.repo ?? config.repo)!, refspec: build.ref };
  }

  const parsed = build
    .pr!.trim()
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//, '')
    .match(/^(?<owner>[\w.-]+)\/(?<repo>[\w.-]+)(?:\/pull\/|#)(?<number>\d+)/);

  assert(
    parsed?.groups,
    `Build "${build.label}": "${build.pr}" is not a pull request link`,
  );

  const { owner, repo, number } = parsed.groups;
  const repoUrl = `https://github.com/${owner}/${repo}`;

  return {
    repoUrl,
    refspec: `pull/${number}/head`,
    pr: { number: Number(number), url: `${repoUrl}/pull/${number}` },
  };
}

/**
 * One clone per repo, re-used across builds and experiments,
 * so later runs only fetch what changed.
 */
async function fetchSource(source: Source) {
  const name = source.repoUrl
    .replace(/^https:\/\/github\.com\//, '')
    .replace('/', '-');
  const dir = path.join(CACHE, 'repos', name);

  if (!existsSync(dir)) {
    await fs.mkdir(path.dirname(dir), { recursive: true });
    await $({
      stdio: 'inherit',
    })`git clone --filter=blob:none ${source.repoUrl} ${dir}`;
  }

  await $({ cwd: dir, stdio: 'inherit' })`git fetch origin ${source.refspec}`;

  const { stdout: sha } = await $({ cwd: dir })`git rev-parse FETCH_HEAD`;

  return { dir, sha };
}

async function checkout(dir: string, sha: string) {
  const { stdout: head } = await $({ cwd: dir })`git rev-parse HEAD`;
  const { stdout: changes } = await $({
    cwd: dir,
  })`git status --porcelain --untracked-files=no`;

  if (head === sha && changes === '') {
    /**
     * The same commit as the last build, so its node_modules stays.
     * The build's own install command checks it.
     */
    await $({ cwd: dir })`git clean -fdxq -e node_modules`;

    return;
  }

  await $({ cwd: dir })`git checkout --quiet --force --detach ${sha}`;

  /**
   * node_modules goes too. A pnpm install over another ref's node_modules
   * can drop packages from the hidden hoist folder (.pnpm/node_modules),
   * and ember.js needs @babel/parser from there.
   * The pnpm store keeps the clean install fast.
   */
  await $({ cwd: dir })`git clean -fdxq`;
}

/**
 * A commit and the build commands decide the tarball,
 * so a later run with the same pair skips the build.
 */
function cachedTarballPath(sha: string) {
  const recipe = createHash('sha256')
    .update(JSON.stringify([config.build, config.tarball]))
    .digest('hex')
    .slice(0, 12);

  return path.join(BUILD_CACHE, `${sha}-${recipe}.tgz`);
}

/**
 * Old builds expire, so a toolchain change that the commit does not
 * show (a new Node, a new pnpm, a moved dependency) cannot hide forever.
 */
async function isFresh(file: string) {
  const stat = await fs.stat(file).catch(() => undefined);

  return stat !== undefined && Date.now() - stat.mtimeMs < BUILD_TTL_MS;
}

async function pruneExpiredBuilds() {
  if (!existsSync(BUILD_CACHE)) return;

  for (const file of await fs.readdir(BUILD_CACHE)) {
    const full = path.join(BUILD_CACHE, file);

    if (!(await isFresh(full))) {
      await fs.rm(full, { force: true });
    }
  }
}

async function buildTarball(build: BuildConfig) {
  const source = sourceOf(build);

  clack.log.step(
    `Building "${build.label}" from ${source.pr?.url ?? `${source.repoUrl} ${source.refspec}`}`,
  );

  const { dir, sha } = await fetchSource(source);
  const cached = cachedTarballPath(sha);

  const tarballDir = path.join(CACHE, 'tarballs', config.name);
  const tarball = path.join(tarballDir, `${build.label}.tgz`);

  await fs.mkdir(tarballDir, { recursive: true });

  if (await isFresh(cached)) {
    await fs.copyFile(cached, tarball);

    clack.log.success(
      `${build.label}: ${sha.slice(0, 10)} already built -> ${path.relative(process.cwd(), tarball)}`,
    );

    return tarball;
  }

  await checkout(dir, sha);

  for (const command of config.build) {
    clack.log.info(`${build.label}: ${command}`);
    await $({ cwd: dir, shell: true, stdio: 'inherit' })`${command}`;
  }

  const pattern = config.tarball ?? '*.tgz';
  const found = await Array.fromAsync(fs.glob(pattern, { cwd: dir }));

  assert(
    found.length === 1,
    `Build "${build.label}": expected one ${pattern} in ${dir}, found ${found.length}`,
  );

  await fs.mkdir(BUILD_CACHE, { recursive: true });
  await fs.copyFile(path.join(dir, found[0]!), cached);
  await fs.copyFile(cached, tarball);

  clack.log.success(
    `${build.label}: ${sha.slice(0, 10)} -> ${path.relative(process.cwd(), tarball)}`,
  );

  return tarball;
}

async function benchmark(build: BuildConfig, tarball: string) {
  const { framework } = config;
  const bench = config.bench ?? {};
  const source = sourceOf(build);

  clack.log.step(`Benchmarking "${build.label}"`);

  await $({ stdio: 'inherit' })`pnpm use-tar-for ${framework} ${tarball}`;

  const flags = [
    `--framework=${framework}`,
    `--cpu-throttle=${bench.cpuThrottle ?? 1}`,
    `--count=${bench.count ?? 10}`,
    `--timeout=${bench.timeout ?? 60_000}`,
    '--yes',
  ];

  for (const name of bench.benches ?? ['all']) {
    flags.push(`--bench=${name}`);
  }

  if (bench.headless ?? true) {
    flags.push('--headless');
  }

  if (bench.uncapped) {
    flags.push('--uncapped');
  }

  if (source.pr) {
    flags.push(`--${framework}=${source.pr.url}`);
  }

  /**
   * With `--yes` and no `--file`, the runner writes the next numbered
   * result set, so the new file is the one that was not there before.
   */
  const before = new Set(await fs.readdir(RESULTS_DIR));

  try {
    for (const command of build.setup ?? []) {
      clack.log.info(`${build.label}: ${command}`);
      await $({ shell: true, stdio: 'inherit' })`${command}`;
    }

    await $({ stdio: 'inherit' })`pnpm bench ${flags}`;
  } finally {
    /**
     * use-tar-for edits each app's package.json and lockfile,
     * and `setup` can edit any file in the framework's apps.
     */
    await $`git checkout --quiet -- frameworks/${framework}`;
    await fs.rm(path.basename(tarball), { force: true });
  }

  const created = (await fs.readdir(RESULTS_DIR)).filter(
    (file) => !before.has(file),
  );

  assert(
    created.length === 1,
    `Expected one new result set in ${RESULTS_DIR}, found ${created.length}`,
  );

  const from = path.join(RESULTS_DIR, created[0]!);
  const result = JSON.parse(await fs.readFile(from, 'utf8'));

  await fs.rm(from);

  clack.log.success(`${build.label}: done`);

  return result;
}

/**
 * One result set with a column per build. The first run supplies the
 * environment and bench info, which every run shares.
 */
function merge(runs: Array<{ build: BuildConfig; result: any }>) {
  const { framework } = config;
  const merged = structuredClone(runs[0]!.result);
  const timing = { buildMs: 0, benchmarkMs: 0, totalMs: 0 };

  merged.results = {};
  merged.notes = {};
  merged.versionOverrides = {};
  merged.selections.frameworks = [];

  for (const { build, result } of runs) {
    const key = `${framework}@${build.label}`;

    merged.results[key] = result.results[framework];
    merged.notes[key] = {
      ...result.notes?.[framework],
      variant: build.label,
    };
    merged.selections.frameworks.push(key);

    if (result.versionOverrides?.[framework]) {
      merged.versionOverrides[key] = result.versionOverrides[framework];
    }

    timing.buildMs += result.timing?.buildMs ?? 0;
    timing.benchmarkMs += result.timing?.benchmarkMs ?? 0;
    timing.totalMs += result.timing?.totalMs ?? 0;
  }

  merged.timing = timing;

  return merged;
}
