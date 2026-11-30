// Mutation testing (SPEC section 4). The closed set of modules mutated by `npm run mutation` is exactly these 8 files:
//   scripts/crap/crapScore.ts, scripts/ratchet/ratchetCheck.ts, scripts/summary/jobSummary.ts  (the quality-gate logic)
//   src/main/ipc/validate.ts, src/main/externalUrlPolicy.ts, src/main/windowSecurity.ts       (IPC validation, navigation policy)
//   src/main/services/s3Url.ts, src/main/services/gzipUtils.ts                                (S3 URL parsing, gzip size bound)
// Stryker's `thresholds.break` is a whole-run score; `scripts/mutation/mutation.ts` additionally fails when any single
// module in this set scores below the same break (scripts/mutation/mutationCheck.ts).
import path from 'node:path';

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest-file',
  plugins: ['@stryker-mutator/vitest-runner', path.resolve('scripts/mutation/vitestFileRunner.mjs')],
  vitest: { configFile: 'vitest.mutation.config.ts', related: false },
  mutate: [
    'scripts/crap/crapScore.ts',
    'scripts/ratchet/ratchetCheck.ts',
    'scripts/summary/jobSummary.ts',
    'src/main/ipc/validate.ts',
    'src/main/externalUrlPolicy.ts',
    'src/main/windowSecurity.ts',
    'src/main/services/s3Url.ts',
    'src/main/services/gzipUtils.ts',
  ],
  reporters: ['clear-text', 'progress', 'html', 'json'],
  htmlReporter: { fileName: 'reports/mutation/mutation.html' },
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  thresholds: { high: 90, low: 85, break: 80 },
  coverageAnalysis: 'perTest',
  // Sized for the CI Mutation stage: an arm64 phone running a 3 GB node:22 container (Jenkinsfile, nodeSh). The vitest runner
  // forces one worker per Stryker runner, so the initial (dry) run executes the whole unit suite serially with perTest
  // coverage; on the phones that takes more than Stryker's default 5-minute limit, which failed builds #24 and #31.
  // Four runners keep the full-suite reruns of the static mutants under the 3 GB cap and well inside the stage's 90 minutes.
  dryRunTimeoutMinutes: 30,
  concurrency: 4,
  tempDirName: '.stryker-tmp',
  cleanTempDir: true,
};
