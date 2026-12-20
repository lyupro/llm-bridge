/** Checks the source bytes and the report's attestation before an export can write. */
import fs from 'node:fs';
import path from 'node:path';
import { isReportSha256, matchesReportSha256, REPORT_FILE } from '../src/home/lib/meta/report-publication.mjs';
import { PROBES_FILE } from '../src/home/lib/runner/arbiter-probes-report.mjs';

export function readAttestedFile(runDir, name, sha256, field) {
  const source = path.join(runDir, name);
  const entry = fs.lstatSync(source, { throwIfNoEntry: false });
  if (!entry) throw new Error(`${name} is missing.`);
  if (!entry.isFile()) throw new Error(`Run must contain ${name} as a regular file.`);
  const bytes = fs.readFileSync(source);
  if (!matchesReportSha256(bytes, sha256)) throw new Error(`${name} no longer matches meta.json#${field}.`);
  return bytes;
}

export function readReportCompanion(runDir, report, sha256) {
  if (!isReportSha256(sha256)) throw new Error(`${PROBES_FILE}: meta.json has an invalid probes_sha256.`);
  const bytes = readAttestedFile(runDir, PROBES_FILE, sha256, 'probes_sha256');
  // OW-143 D2 binds these verified bytes to the report even if the recorded companion hash is replaced.
  if (!report.includes(sha256, 'ascii')) {
    throw new Error(`${REPORT_FILE} does not attest to the recorded ${PROBES_FILE} SHA-256.`);
  }
  return bytes;
}
