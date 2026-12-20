/**
 * Detects repeated decision IDs across each whole top-level plan.
 * The operator rule of 2026-12-18 assigns one folder to each plan, so its
 * decisions must stay unique across the README, item files, and history.
 * Plan_80 E29: decisions are appended in later sections, so a section-limited scan
 * missed the real duplicate E25, making references to that ID ambiguous.
 */
import fs from 'node:fs';
import path from 'node:path';

function collectMarkdown(directory, relative, files) {
  for (const entry of fs.readdirSync(path.join(directory, relative), { withFileTypes: true })) {
    const child = `${relative}/${entry.name}`;
    if (entry.isDirectory()) collectMarkdown(directory, child, files);
    else if (entry.isFile() && entry.name.endsWith('.md')) files.push(child);
  }
}

export function checkDecisionIds(root) {
  const directory = path.join(root, 'docs/plans');
  if (!fs.existsSync(directory)) return [];

  const plans = new Map();
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.name.startsWith('Plan_')) continue;
    const isFile = entry.isFile() && entry.name.endsWith('.md');
    if (!isFile && !entry.isDirectory()) continue;
    const name = isFile ? entry.name.slice(0, -3) : entry.name;
    if (!plans.has(name)) plans.set(name, {});
    const plan = plans.get(name);
    if (isFile) plan.file = entry.name;
    else plan.folder = entry.name;
  }

  const violations = [];
  for (const name of [...plans.keys()].sort()) {
    const { file, folder } = plans.get(name);
    const files = [];
    if (folder) collectMarkdown(directory, folder, files);
    files.sort();
    if (file) files.unshift(file);

    const ids = new Map();
    for (const relative of files) {
      const lines = fs.readFileSync(path.join(directory, relative), 'utf8').split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        const match = line.match(/^- \*\*([A-Z]{1,3}(?:-[A-Z]{1,3})?\d+[a-z]?)(?: —|\. (?!—))/);
        if (!match) continue;
        if (!ids.has(match[1])) ids.set(match[1], []);
        ids.get(match[1]).push({ relative, line: index + 1 });
      }
    }
    for (const [id, locations] of ids) {
      if (locations.length < 2) continue;
      const places = locations.map(({ relative, line }) => `docs/plans/${relative}:${line}`);
      const repeats = folder ? places.join(', ') : `lines ${locations.map(({ line }) => line).join(', ')}`;
      violations.push(`${places[0]}: decision id ${id} repeats at ${repeats}`);
    }
  }
  return violations;
}
