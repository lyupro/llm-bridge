/** Writes only the requested role; Plan_56 step 3 validates its pair before the shared edit. */
import path from 'node:path';
import { CONFIG_PATH } from '../src/home/lib/run-config.mjs';
import { ROLES, validateRunConfig } from '../src/home/lib/config-validate.mjs';
import { readJsonFileSync } from '../src/home/lib/json-file.mjs';
import { editRunConfig } from '../src/home/lib/config-edit.mjs';
import { InstalledModelCatalogueError, readModelSetCatalogue } from './installed-model-catalogue.mjs';
import { withCommandHelp } from './command-help.mjs';

const failure = (exitCode, message) => ({ exitCode, output: `llm-bridge model: ${message}` });
const refusal = (message) => Object.assign(new Error(message), { exitCode: 2 });

function parseChanges(args) {
  const changes = {};
  let positionalModel = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    let field;
    let value = argument;
    if (argument.startsWith('-')) {
      if (argument !== '--model' && argument !== '--family' && argument !== '--effort') {
        throw new Error(withCommandHelp('model set', `unexpected argument "${argument}".`));
      }
      field = argument.slice(2);
      value = args[++index];
      if (value === undefined || value.startsWith('-')) throw new Error(`missing value for ${argument}.`);
    } else {
      const fields = changes.family === undefined ? ['model', 'effort'] : ['effort'];
      field = fields.find((key) => changes[key] === undefined);
      if (!field) throw new Error(withCommandHelp('model set', `unexpected argument "${argument}".`));
      if (field === 'model') positionalModel = true;
    }
    if (changes[field] !== undefined) throw new Error(`${field} was supplied more than once.`);
    if (field !== 'family' && (!value || /\s/.test(value))) {
      throw new Error(`${field} must be a non-empty single word with no whitespace.`);
    }
    changes[field] = value;
  }
  if (changes.model !== undefined && changes.family !== undefined) {
    throw new Error('--family cannot be combined with a positional model or --model.');
  }
  if (!Object.keys(changes).length) throw new Error('set requires a model, --family or --effort value.');
  return { changes, positionalModel };
}

export function readProfiles(configPath) {
  let config;
  try {
    config = readJsonFileSync(configPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    config = {};
  }
  validateRunConfig(configPath, config);
  // The reader trims fields and drops empty profiles. Those are not edits the operator asked for.
  return { ...config.models };
}

// The same sentence the config module already prints for a profile. A serialized object here
// would be the second spelling of one idea, and the operator reading it is a person, not a parser.
export function describe(profile, candidate) {
  if (!profile || !Object.keys(profile).length) return 'not set (Codex chooses)';
  const target = profile.family ? `family ${profile.family}` : profile.model || 'default model';
  const model = candidate === undefined ? target : `${target} (current candidate ${candidate})`;
  return `${model}${profile.effort ? ` at ${profile.effort} effort` : ''}`
    + (profile.speed ? ` on ${profile.speed} tier` : '');
}

export async function editModelProfile(action, argv, options) {
  const [role, ...args] = argv;
  if (!ROLES.includes(role)) {
    return failure(2, `${role ? `unknown role "${role}"` : 'role is required'}. Allowed roles: ${ROLES.join(', ')}.`);
  }
  let selection;
  try {
    if (action === 'unset' && args.length) throw new Error(withCommandHelp('model unset', `unexpected argument "${args[0]}".`));
    if (action === 'set') selection = parseChanges(args);
  } catch (error) {
    return failure(2, error.message);
  }

  try {
    const configPath = path.resolve(options.configPath ?? CONFIG_PATH);
    let catalogue;
    if (action === 'set') {
      try {
        catalogue = await readModelSetCatalogue(options);
      } catch (error) {
        if (error instanceof InstalledModelCatalogueError) return { exitCode: 1, output: error.message };
        return failure(1, `live catalogue unavailable; refusing to set ${role}: ${error?.message ?? String(error)}`);
      }
      const { changes, positionalModel } = selection;
      const { rows, isCodexFamilyWord } = catalogue;
      if (positionalModel && !rows.some(({ slug }) => slug === changes.model)
        && isCodexFamilyWord(changes.model)) {
        changes.family = changes.model;
        delete changes.model;
      }
    }
    let profiles;
    let before;
    let hiddenNotice = '';
    let previousTarget;
    let candidate;
    await editRunConfig('models', (current) => {
      // An absent key is a config that has no profiles yet, not a malformed one: validating
      // {models: undefined} turned "no configured model" into the validator's own refusal.
      if (current !== undefined) validateRunConfig(configPath, { models: current });
      profiles = { ...current };
      before = profiles[role];
      hiddenNotice = '';
      if (action === 'set') {
        const { changes } = selection;
        const { rows, selectFamilyModel } = catalogue;
        const target = { model: before?.model?.trim(), family: before?.family };
        // D40/D41 and OW-094: revalidate against the same rows and refuse a concurrent target edit.
        if (previousTarget && (target.model !== previousTarget.model || target.family !== previousTarget.family)) {
          throw new Error('The profile changed while the catalogue was being read; nothing was written. Run the command again.');
        }
        const after = { ...before, ...changes };
        if (changes.family !== undefined) delete after.model;
        if (changes.model !== undefined) delete after.family;
        const effort = after.effort?.trim();
        let entry;
        if (after.family !== undefined) {
          try {
            ({ row: entry, slug: candidate } = selectFamilyModel(rows, after.family));
          } catch (error) {
            if (['no-listed-member', 'ambiguous-version', 'invalid-family'].includes(error.code)) {
              throw refusal(`${error.message} Nothing written.`);
            }
            throw error;
          }
        } else {
          const modelId = after.model?.trim();
          if (!modelId) throw refusal(`${role} has no configured model; supply a model or --model.`);
          entry = rows.find(({ slug }) => slug === modelId);
          if (!entry) {
            throw refusal(`unknown model "${after.model}". Available models: ${rows.map(({ slug }) => slug).join(', ') || '(empty catalogue)'}. Nothing written.`);
          }
        }
        const modelName = candidate ?? after.model;
        if (effort !== undefined && !entry.supportedReasoningLevels.includes(effort)) {
          const origin = changes.effort === undefined ? 'existing effort' : 'effort';
          throw refusal(`${origin} "${after.effort}" is not supported by model "${modelName}". `
            + `Supported depths: ${entry.supportedReasoningLevels.join(', ') || '(no depths advertised)'}. `
            + 'Supply a supported effort explicitly. Nothing written.');
        }
        if (after.speed !== undefined && !entry.serviceTiers.some(({ id }) => id === after.speed.trim())) {
          // Two sentences rather than a list that reads "tiers: (no tier)": a model offering none at
          // all is a different answer from one offering others, and the operator acts on it differently.
          const offered = entry.serviceTiers.length
            ? `Accelerated tiers it does offer: ${entry.serviceTiers.map(({ id }) => id).join(', ')}.`
            : 'That model offers no accelerated tier at all.';
          throw refusal(`existing speed "${after.speed}" is not supported by model "${modelName}". `
            + `${offered} `
            + `Remove the pin with model speed ${role} unset first. Nothing written.`);
        }
        previousTarget = target;
        if (entry.hidden) hiddenNotice = `Model "${entry.slug}" is hidden in the Codex catalogue.\n`;
        profiles[role] = after;
      } else {
        delete profiles[role];
      }
      return profiles;
    }, configPath);
    return {
      exitCode: 0,
      output: `${hiddenNotice}${role}: ${describe(before)} -> ${describe(profiles[role], candidate)}\n`
        + (candidate === undefined ? '' : 'The candidate is re-resolved on each fresh launch.\n')
        + `Config file: ${configPath}\n`
        + 'Machine-wide: shared by every project on this machine, not per-project.',
    };
  } catch (error) {
    if (error.exitCode === 2) return failure(2, error.message);
    return failure(1, `cannot ${action} profile: ${error?.message ?? String(error)}`);
  }
}
