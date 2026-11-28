/** Shows and edits machine-wide delegated profiles using the live catalogue (Plan_56). */
import path from 'node:path';
import { AGENTS } from '../src/home/lib/agents.mjs';
import { CONFIG_PATH, readRunConfig } from '../src/home/lib/run-config.mjs';
import { runProfile } from '../src/home/lib/runner/codex-args.mjs';
import { InstalledModelCatalogueError, readModelCatalogue, readModelSetCatalogue } from './installed-model-catalogue.mjs';
import { editModelProfile } from './model-set.mjs';
import { editModelSpeed } from './model-speed.mjs';
import { readCodexUserTier } from './codex-user-config.mjs';
import { renderTable } from './table.mjs';
import { withCommandHelp } from './command-help.mjs';

const PROFILE_COLUMNS = ['role', 'model', 'effort', 'speed', 'source']
  .map((key) => ({ key, header: key, fixed: true }));
const CATALOGUE_COLUMNS = ['slug', 'reasoning levels', 'default level', 'fast tier', 'visibility']
  .map((key) => ({ key, header: key, fixed: true }));

// Codex supplies the unpinned default. OW-094 family rows identify the configured selector.
const MODEL_SOURCE = { config: 'config file' };
const EFFORT_SOURCE = { config: 'config file', request: 'this run' };

function profileSource(profile, role, userTier) {
  const model = profile.family ? `config file (family ${profile.family})`
    : MODEL_SOURCE[profile.model_source] ?? 'not set (Codex chooses)';
  const effort = EFFORT_SOURCE[profile.effort_source] ?? 'package default';
  const source = model === effort ? model : `model: ${model}; effort: ${effort}`;
  const speed = profile.speed_source === 'config' ? 'config file'
    : role === 'build' && userTier ? `operator Codex config (${userTier})` : 'not pinned';
  const ignored = role === 'build' ? '' : ' (operator Codex config not read)';
  return `${source}; speed: ${speed}${ignored}`;
}

/** Returns output for the dispatcher; explicit edit actions use the shared config writer. */
export async function model(argv = [], options = {}) {
  let action;
  let optionArgs = argv;
  if (argv[0] && !argv[0].startsWith('-')) {
    action = argv[0];
    optionArgs = argv.slice(1);
  }
  if (action === 'set' || action === 'unset') {
    return editModelProfile(action, optionArgs, options);
  }
  if (action === 'speed') return editModelSpeed(optionArgs, options);
  if (action && action !== 'list') {
    return { exitCode: 2, output: withCommandHelp('model', `llm-bridge model: unknown action "${action}". Use model, model list, model set, model unset or model speed.`) };
  }
  if (optionArgs.length) {
    return { exitCode: 2, output: withCommandHelp('model', `llm-bridge model: unexpected argument "${optionArgs[0]}".`) };
  }

  try {
    if (action === 'list') {
      const rows = await readModelCatalogue(options);
      return {
        exitCode: 0,
        output: renderTable(CATALOGUE_COLUMNS, rows, options.terminalWidth)
          + (rows.length ? '' : '\nNo models returned by the live catalogue.'),
      };
    }

    const configPath = path.resolve(options.configPath ?? CONFIG_PATH);
    const config = readRunConfig(configPath);
    const userTier = readCodexUserTier(options);
    const hasFamily = Object.values(config.models).some(({ family }) => family);
    let catalogue;
    let lookupError;
    if (hasFamily) {
      // Plan_56 D24 keeps exact-only diagnostics offline. Family rows share one lookup (OW-094).
      try {
        catalogue = await readModelSetCatalogue(options);
      } catch (error) {
        lookupError = error?.message ?? String(error);
      }
    }
    const rows = Object.entries(AGENTS).map(([agent, { role }]) => {
      const family = config.models[role]?.family;
      let familyResolution;
      let reason = lookupError;
      if (family && catalogue) {
        try {
          const { slug } = catalogue.selectFamilyModel(catalogue.rows, family);
          familyResolution = { family, slug };
        } catch (error) {
          reason = error?.message ?? String(error);
        }
      }
      const profile = runProfile({ agent, models: config.models, familyResolution });
      let model = profile.model || 'Codex default (not pinned)';
      if (profile.model_source === 'family') {
        model = `family ${profile.family}: ${profile.model} (current candidate)`;
      } else if (profile.model_source === 'family-unresolved') {
        model = `family ${profile.family}: candidate unavailable — ${reason ?? 'The installed selector did not return a candidate slug.'}`;
      }
      return {
        role,
        model,
        effort: profile.effort,
        speed: profile.speed || 'not pinned',
        source: profileSource(profile, role, userTier),
      };
    });
    return {
      exitCode: 0,
      output: `${renderTable(PROFILE_COLUMNS, rows, options.terminalWidth)}\n\n`
        + (hasFamily ? 'Family preview: The current candidate is the newest listed model now and is re-resolved on each fresh launch.\n' : '')
        + `Config file: ${configPath}\n`
        + 'Machine-wide: shared by every project on this machine, not per-project.\n'
        + 'Set: llm-bridge model set <role> <model> [effort] · catalogue: llm-bridge model list',
    };
  } catch (error) {
    if (error instanceof InstalledModelCatalogueError) return { exitCode: 1, output: error.message };
    const subject = action === 'list' ? 'live catalogue unavailable; refusing to list models' : 'cannot read profile';
    return { exitCode: 1, output: `llm-bridge model: ${subject}: ${error?.message ?? String(error)}` };
  }
}
