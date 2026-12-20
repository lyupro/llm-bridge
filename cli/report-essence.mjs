/** Reads the closed run's structured answer and prints a bounded, read-only view. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS } from '../src/home/lib/agents.mjs';
import { parseJsonBytes, readJsonFileSync } from '../src/home/lib/json-file.mjs';
import { renderEssence } from '../src/home/lib/meta/essence.mjs';
import { checkNotRunning, checkStatus, fullRunFolder, readRunRecord, runFile } from './report-run-record.mjs';

function checkVerdict(meta, status) {
  checkStatus(status, meta);
  // Print a verdict this package version does not know as recorded. Judging it belongs to the installed home (OW-098 D9).
  if (typeof meta.status !== 'string' || !meta.status.trim()) throw new Error('meta.json has no recorded verdict.');
  if (typeof meta.agent !== 'string' || !Object.hasOwn(AGENTS, meta.agent)) {
    throw new Error('meta.json has no recognized recorded role.');
  }
  if (meta.agent === 'codex-advisor' && !['scope', 'advise'].includes(meta.phase)) {
    throw new Error('A codex-advisor run must have a valid recorded phase in meta.json.');
  }
  if (meta.status === 'OK' && ['failed', 'abandoned', 'aborted_pre_start'].includes(status.state)) {
    throw new Error('status.json#state contradicts the OK verdict in meta.json.');
  }
  if (status.finished_at && meta.finished_at && status.finished_at !== meta.finished_at) {
    throw new Error('status.json#finished_at contradicts meta.json#finished_at.');
  }
}

function readAnswer(runDir, meta) {
  const name = AGENTS[meta.agent].result;
  const bytes = fs.readFileSync(runFile(runDir, name));
  if (Object.hasOwn(meta, 'answer_sha256')) {
    const digest = meta.answer_sha256;
    // Verify the exact bytes that are parsed, including any BOM and trailing whitespace.
    if (typeof digest !== 'string' || digest.length !== 64 || /[^0-9a-f]/u.test(digest)) {
      throw new Error('meta.json has an invalid answer_sha256.');
    }
    if (createHash('sha256').update(bytes).digest('hex') !== digest) {
      throw new Error(`${name} no longer matches meta.json#answer_sha256.`);
    }
  }
  const answer = parseJsonBytes(name, bytes);
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
    throw new Error(`${name} must contain a structured answer.`);
  }
  return answer;
}

function scoutQuestions(runDir) {
  const file = runFile(runDir, 'questions.json', { optional: true });
  if (!file) return [];
  const questions = readJsonFileSync(file);
  if (!Array.isArray(questions) || questions.some((question) => typeof question?.id !== 'string' || !question.id.trim())) {
    throw new Error('questions.json must contain a list of questions with ids.');
  }
  return questions;
}

function existingReport(file) {
  // Only inspect the directory entry on refusal. A detailed report is never opened here.
  try {
    return file && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

export function reportEssence({ run }) {
  let meta;
  let reportPath;
  try {
    const runDir = fullRunFolder(run);
    reportPath = path.join(runDir, 'report.md');
    const status = readRunRecord(runDir, 'status.json');
    // An in-flight run normally has no verdict yet. Diagnose its state before opening meta.json.
    checkNotRunning(status);
    const recorded = readRunRecord(runDir, 'meta.json');
    checkVerdict(recorded, status);
    meta = recorded;
    const answer = readAnswer(runDir, meta);
    const questions = meta.agent === 'codex-scout' ? scoutQuestions(runDir) : [];
    return { exitCode: 0, output: renderEssence({ meta, answer, questions, reportPath }) };
  } catch (error) {
    return { exitCode: 1, output: renderEssence({ meta, problem: error.message, reportPath: existingReport(reportPath) }) };
  }
}
