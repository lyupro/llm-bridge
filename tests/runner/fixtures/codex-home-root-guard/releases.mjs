/** Supplies synthetic release evidence for the Plan_86 D3 guard fixtures. */
import fs from 'node:fs';

export const RELEASE_FILE = 'codex-home-root-refusal-releases.json';
export const WORKER_RELEASE = {
  versionLine: 'codex-cli 998.0.0-test+worker',
  version: '998.0.0-test+worker',
  checkRecordId: '00000000-0000-4000-8000-000000000001',
};
export const READINESS_RELEASE = {
  versionLine: 'codex-cli 998.0.0-test+readiness',
  version: '998.0.0-test+readiness',
  checkRecordId: '00000000-0000-4000-8000-000000000002',
};

export function writeReleases(file, ...releases) {
  fs.writeFileSync(file, JSON.stringify({ schema: 1, releases }), 'utf8');
}
