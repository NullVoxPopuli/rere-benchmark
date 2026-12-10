import assert from 'node:assert';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { inspect } from 'node:util';

import * as clack from '@clack/prompts';

import * as args from './arg.ts';
import { prsSinceLastResultSet } from './prs.ts';
import { frameworks } from './repo.ts';
import {
  assertSameEnvironment,
  info,
  saveBenchmarkInfo,
  saveNotes,
  savePrNotes,
  saveVersionOverrides,
} from './results.ts';

import type { PullRequestNote } from '../../results/app/types.ts';

export interface BenchmarkInfo {
  /**
   * The benchmark name.
   */
  name: string;
  /**
   * The name of the app to launch.
   * Every framework must have a matching app name
   * for each benchmark, unless its `notes.json` skips the app.
   */
  app: string;
  /**
   * Configuration passed to the benchmark via query params
   */
  query: string;
  /**
   * Certain benchmarks intended to have observation, such as the dbmon bench -- where we take FPS samples of sliding window averages.
   *
   * Most benchmarks though will start a task and measure the time to completion of that task.
   *
   * The dbmon bench doesn't have completion,
   * as instead of measuring "duration of a task",
   * we are measuring "responsiveness" of the web page.
   */
  ignoreCount?: boolean;
  /**
   * All benchmarks emit a :start and :done mark.
   * But for some benchmarks, we don't care about those,
   * and instead want a different measurement.
   *
   * This option tells us which mark names to use for measurement.
   * and when doing so, we'll use the "detail", instead of the at/startTime
   *
   */
  measure?: string;

  /**
   * For the measured value, assume smaller values are better unless this is set to bigger.
   */
  whatsBetter: 'bigger' | 'smaller';

  /**
   * What units are measured? this will be displayed in the UI
   */
  units: string;

  /**
   * Which table section the results app shows this bench under.
   * Benches without a section are grouped by `whatsBetter` alone.
   */
  section?: 'effects';
}

const variants = [
  // Batching is a fair (low-level) technique, but I don't know if I want it always present.
  // We'll see if I change my mind when Solid v2 comes out.
  //
  // I don't think users should have to think about whether or not to use batching.
  // This is why by defaultl it is "off"
  { name: '', query: '' },
  // { name: 'w/ manual batching', query: '&manualBatch=true' },
];

const randomAwaitChance = 100;

/**
 * TODO: make the bigger is better benchmark mutually exclusive
 *       to the smaller is better benchmarks
 */
const benchmarks: BenchmarkInfo[] = [
  {
    name: 'DB Monitor w/ chat simulation',
    app: 'dbmon-with-chat',
    query: '',
    // This is a long running bench which we'll be taking multiple samples from
    ignoreCount: true,
    measure: 'fps',
    whatsBetter: 'bigger',
    units: 'FPS',
  },
  {
    name: 'Incrementing Render Effect',
    app: 'incrementing-render-effect',
    query: '&updates=100000',
    whatsBetter: 'smaller',
    units: 'ms',
    section: 'effects',
  },
  {
    name: '1 item, 1k updates (async)',
    app: 'one-item-many-updates',
    query: `&updates=1000&percentRandomAwait=${randomAwaitChance}`,
    whatsBetter: 'smaller',
    units: 'ms',
  },
  {
    name: '1 item, 1k updates',
    app: 'one-item-many-updates',
    query: '&updates=1000&percentRandomAwait=0',
    whatsBetter: 'smaller',
    units: 'ms',
  },
  // {
  //   name: '1 item, 1k updates, triggered by render',
  //   app: 'one-item-many-updates',
  //   query: '&updates=1000&percentRandomAwait=0',
  // whatsBetter: 'smaller',
  // units: 'ms',
  // },
  {
    name: '1 item, 100k updates (async)',
    app: 'one-item-many-updates',
    query: `&updates=100000&percentRandomAwait=${randomAwaitChance}`,
    whatsBetter: 'smaller',
    units: 'ms',
  },
  {
    name: '1 item, 100k updates',
    app: 'one-item-many-updates',
    query: '&updates=100000&percentRandomAwait=0',
    whatsBetter: 'smaller',
    units: 'ms',
  },
  {
    name: '1k items, 1 update each (sequentially, async)',
    app: 'ten-k-items-one-time',
    query: `&items=1000&updates=1000&percentRandomAwait=${randomAwaitChance}`,
    whatsBetter: 'smaller',
    units: 'ms',
  },
  {
    name: '1k items, 1 update each (sequentially)',
    app: 'ten-k-items-one-time',
    query: '&items=1000&updates=1000&percentRandomAwait=0',
    whatsBetter: 'smaller',
    units: 'ms',
  },
  {
    name: '1k items 1 update on 5% (random, async)',
    app: 'ten-k-items-one-time',
    query: `&items=1000&updates=50&random=true&percentRandomAwait=${randomAwaitChance}`,
    whatsBetter: 'smaller',
    units: 'ms',
  },
  {
    name: '1k items 1 update on 5% (random)',
    app: 'ten-k-items-one-time',
    query: '&items=1000&updates=50&random=true&percentRandomAwait=0',
    whatsBetter: 'smaller',
    units: 'ms',
  },
  {
    name: '1k items 1 update on 25% (random, async)',
    app: 'ten-k-items-one-time',
    query: `&items=1000&updates=250&random=true&percentRandomAwait=${randomAwaitChance}`,
    whatsBetter: 'smaller',
    units: 'ms',
  },
  {
    name: '1k items 1 update on 25% (random)',
    app: 'ten-k-items-one-time',
    query: '&items=1000&updates=250&random=true&percentRandomAwait=0',
    whatsBetter: 'smaller',
    units: 'ms',
  },
  {
    name: '1 value, 1k consumers, 10k updates (bursts of 100)',
    app: 'fan-out',
    query: '&consumers=1000&updates=10000&burstSize=100',
    whatsBetter: 'smaller',
    units: 'ms',
  },
  {
    name: '1 value, 1k consumers, 10k updates (bursts of 1000)',
    app: 'fan-out',
    query: '&consumers=1000&updates=10000&burstSize=1000',
    whatsBetter: 'smaller',
    units: 'ms',
  },
  {
    name: '1 value, 1k consumers, 10k updates (single burst)',
    app: 'fan-out',
    query: '&consumers=1000&updates=10000&burstSize=10000',
    whatsBetter: 'smaller',
    units: 'ms',
  },
];

async function getFrameworks() {
  if (args.FRAMEWORK === args.ALL) {
    return [...frameworks.values()];
  }

  let selectedFrameworks: string[] | undefined = args.FRAMEWORK
    ? [args.FRAMEWORK]
    : undefined;

  if (!selectedFrameworks && args.YES) {
    throw new Error(`--yes needs --framework, there is no default to take`);
  }

  if (!selectedFrameworks) {
    const result = await clack.multiselect({
      message: 'Which frameworks?',
      options: [...frameworks.values()].map((fw) => {
        return { value: fw, label: fw };
      }),
    });

    if (clack.isCancel(result)) {
      clack.log.info('Cancelled');
      process.exit(1);
    }

    selectedFrameworks = result;
  }

  return selectedFrameworks;
}

/**
 * The bench selection recorded in an existing result file, so `--file`
 * (and `pnpm bench:add` on top of it) re-runs exactly what the file holds.
 */
async function benchNamesFrom(filePath: string) {
  const buffer = await readFile(filePath);
  const file = JSON.parse(buffer.toString());
  const names: unknown = file.selections?.benches;

  assert(
    Array.isArray(names) && names.length > 0,
    `${filePath} does not record which benches it ran (selections.benches)`,
  );

  return names as string[];
}

/**
 * The named benches, warning about names that do not match any bench --
 * a rename since the names were recorded, or a typo.
 */
function benchesNamed(names: string[], source: string) {
  const known = benchmarks.filter((bench) => names.includes(bench.name));
  const unknown = names.filter(
    (name) => !known.some((bench) => bench.name === name),
  );

  if (unknown.length > 0) {
    clack.log.warn(
      `Bench names from ${source} that do not exist (skipped):\n` +
        unknown.map((name) => `  ${name}`).join('\n') +
        `\n\nBench names (quote them for the shell):\n` +
        benchmarks.map((bench) => `  '${bench.name}'`).join('\n'),
    );
  }

  assert(known.length > 0, `No existing benches were named by ${source}`);

  return known;
}

async function getBenches() {
  if (args.BENCH_NAME === args.ALL) {
    return benchmarks;
  }

  if (args.BENCH_NAMES.length > 0) {
    return benchesNamed(args.BENCH_NAMES, '--bench');
  }

  if (args.FILE) {
    const names = await benchNamesFrom(args.FILE);
    const known = benchesNamed(names, args.FILE);

    clack.log.info(
      `Benches recorded in ${args.FILE}:\n` +
        known.map((bench) => `  ${bench.name}`).join('\n'),
    );

    return known;
  }

  if (args.YES) {
    throw new Error(`--yes needs --bench, there is no default to take`);
  }

  const result = await clack.multiselect({
    message: 'Which benchmarks?',
    options: benchmarks.map((b) => {
      return { value: b, label: b.name };
    }),
  });

  if (clack.isCancel(result)) {
    clack.log.info('Cancelled');
    process.exit(1);
  }

  return result;
}

const RESULTS_DIR = './results/public/results';

/**
 * Result files are numbered sequentially (`1.json`, `2.json`, ...), so a
 * new run's file is one past the highest number already used. Anything
 * that isn't a plain number doesn't participate.
 */
function nextResultFileName(existing: string[]) {
  let highest = 0;

  for (const file of existing) {
    if (!file.endsWith('.json')) continue;

    const number = Number(basename(file, '.json'));

    if (Number.isInteger(number) && number > highest) {
      highest = number;
    }
  }

  return `${highest + 1}.json`;
}

const startOfYesterday = new Date();

startOfYesterday.setHours(0, 0, 0, 0);
startOfYesterday.setDate(startOfYesterday.getDate() - 1);

const RUN_DATE_FORMAT = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

/**
 * Appending only makes sense into a fresh result set, so only files whose
 * run started today or yesterday are offered. The run date lives inside
 * each file (names are just numbers), so the files have to be opened.
 */
async function recentResultFiles(existing: string[]) {
  const recent: Array<{ file: string; date: Date }> = [];

  for (const file of existing) {
    if (!file.endsWith('.json')) continue;

    const buffer = await readFile(join(RESULTS_DIR, file));
    const json = JSON.parse(buffer.toString());
    const date = new Date(json.date);

    if (Number.isNaN(date.getTime())) continue;
    if (date < startOfYesterday) continue;

    recent.push({ file, date });
  }

  return recent;
}

async function getFilePath() {
  if (args.FILE) {
    assert(
      existsSync(args.FILE),
      `--file=${args.FILE} does not exist -- it appends to a result set that has already been created`,
    );

    return args.FILE;
  }

  const existing = await readdir(RESULTS_DIR);
  const fresh = nextResultFileName(existing);

  if (args.YES) {
    return `${RESULTS_DIR}/${fresh}`;
  }

  const recent = await recentResultFiles(existing);

  const result = await clack.select({
    message: 'Where to save?',
    options: [{ value: fresh, label: 'New file', hint: fresh }].concat(
      recent.map(({ file, date }) => {
        return { value: file, label: file, hint: RUN_DATE_FORMAT.format(date) };
      }),
    ),
  });

  if (clack.isCancel(result)) {
    clack.log.info('Cancelled');
    process.exit(1);
  }

  return `${RESULTS_DIR}/${result}`;
}

export async function getBenchInfo() {
  const selectedFrameworks = await getFrameworks();

  for (const framework of Object.keys(args.VERSION_OVERRIDES)) {
    if (selectedFrameworks.includes(framework)) continue;

    clack.log.warn(
      `--${framework} was given a PR, but ${framework} is not being benchmarked`,
    );
  }

  const selectedBenches = await getBenches();
  const filePath = await getFilePath();

  await assertSameEnvironment(filePath);

  // resolved before the confirm below, so what will be recorded is part
  // of the "does this look correct?" review
  let prNotes: PullRequestNote[] = [];

  if (args.INCLUDE_PRS) {
    const found = await prsSinceLastResultSet(filePath);

    if (found && found.prs.length > 0) {
      prNotes = found.prs;

      clack.log.info(
        `PRs since the previous result set (${found.since}):\n` +
          found.prs
            .map((pr) => `  ${pr.url}${pr.title ? ` — ${pr.title}` : ''}`)
            .join('\n'),
      );
    } else {
      clack.log.warn(
        `--include-prs: no PRs found since the previous result set`,
      );
    }
  }

  console.info(inspect(info, { showHidden: false, depth: null, colors: true }));
  console.log(`
    Results will be written to ${filePath}
  `);

  const letsgo = args.YES
    ? true
    : await clack.confirm({
        message: 'Does this information look correct?',
      });

  if (!letsgo || clack.isCancel(letsgo)) {
    clack.log.info('Exiting');
    process.exit(1);
  }

  assert(selectedBenches, `Must select at least one benchmark`);
  assert(selectedBenches.length > 0, `Must select at least one benchmark`);

  const apps = new Set(selectedBenches.map((b) => b.app));

  await saveBenchmarkInfo(
    {
      benches: selectedBenches,
      frameworks: selectedFrameworks,
    },
    filePath,
  );

  await saveVersionOverrides(args.VERSION_OVERRIDES, filePath);
  await saveNotes(selectedFrameworks, filePath);
  await savePrNotes(prNotes, filePath);

  return {
    apps,
    benches: selectedBenches,
    frameworks: selectedFrameworks,
    variants: variants,
    filePath,
  };
}
