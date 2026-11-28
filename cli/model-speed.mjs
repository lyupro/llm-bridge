/** Plan_56 step 4: paid tiers are catalogue decisions applied only by an explicit second call. */
import path from 'node:path';
import { CONFIG_PATH } from '../src/home/lib/run-config.mjs';
import { ROLES, validateRunConfig } from '../src/home/lib/config-validate.mjs';
import { editRunConfig } from '../src/home/lib/config-edit.mjs';
import { InstalledModelCatalogueError, readModelCatalogue, readModelSetCatalogue } from './installed-model-catalogue.mjs';
import { describe, readProfiles } from './model-set.mjs';
import { withCommandHelp } from './command-help.mjs';

const failure = (exitCode, message) => ({ exitCode, output: `llm-bridge model: ${message}` });
const refusal = (message) => Object.assign(new Error(message), { exitCode: 2 });
const unexpected = (argument) => {
  const result = failure(2, `unexpected argument "${argument}".`);
  return { ...result, output: withCommandHelp('model speed', result.output) };
};

export async function editModelSpeed(argv, options) {
  const [role, speed, confirmation, ...extra] = argv;
  const dashArgument = argv.find((arg) => typeof arg === 'string' && arg.startsWith('-'));
  if (dashArgument !== undefined) return unexpected(dashArgument);
  if (!ROLES.includes(role)) {
    return failure(2, `${role ? `unknown role "${role}"` : 'role is required'}. Allowed roles: ${ROLES.join(', ')}.`);
  }
  if (typeof speed !== 'string' || !speed || /\s/.test(speed)) {
    return failure(2, 'speed requires a tier identifier: a non-empty single word with no whitespace, or unset.');
  }
  // OW-094: the family preview carries its candidate into a separate CLI invocation.
  const expectedCandidate = /^confirm=(\S+)$/.exec(confirmation)?.[1];
  if (confirmation !== undefined && (speed === 'unset' || (confirmation !== 'confirm' && !expectedCandidate))) {
    return unexpected(confirmation);
  }
  if (extra.length) return unexpected(extra[0]);

  try {
    const configPath = path.resolve(options.configPath ?? CONFIG_PATH);
    const familyRequired = `${role} no longer has a configured family. Run a fresh speed preview. Nothing written.`;
    let rows;
    let selectFamilyModel;
    let tier;
    if (speed !== 'unset') {
      const configured = readProfiles(configPath)[role];
      if (expectedCandidate && !configured?.family) throw refusal(familyRequired);
      if (!configured?.model && !configured?.family) {
        return failure(2, `${role} has no configured model; run model set ${role} <model> first. Nothing written.`);
      }
      try {
        if (configured.family) ({ rows, selectFamilyModel } = await readModelSetCatalogue(options));
        else rows = await readModelCatalogue(options);
      } catch (error) {
        if (error instanceof InstalledModelCatalogueError) return { exitCode: 1, output: error.message };
        return failure(1, `live catalogue unavailable; refusing to set ${role} speed: ${error?.message ?? String(error)}`);
      }
    }

    let change;
    let candidate;
    let previousTarget;
    const transform = (current) => {
      // Same absent-key rule as model-set: a missing config still answers about the role.
      if (current !== undefined) validateRunConfig(configPath, { models: current });
      const profiles = { ...current };
      const before = profiles[role];
      if (speed !== 'unset') {
        const target = { model: before?.model?.trim(), family: before?.family };
        // D40/D41 and OW-094: a write retry must validate the same configured target.
        if ((previousTarget && (target.model !== previousTarget.model || target.family !== previousTarget.family))
          || (target.family && !selectFamilyModel)) {
          throw new Error('The profile changed while the catalogue was being read; nothing was written. Run the command again.');
        }
        if (expectedCandidate && !target.family) throw refusal(familyRequired);
        if (!target.model && !target.family) {
          throw refusal(`${role} has no configured model; run model set ${role} <model> first. Nothing written.`);
        }
        let modelId = target.model;
        let entry;
        if (target.family) {
          try {
            ({ row: entry, slug: modelId } = selectFamilyModel(rows, target.family));
          } catch (error) {
            if (['no-listed-member', 'ambiguous-version', 'invalid-family'].includes(error.code)) {
              throw refusal(`${error.message} Nothing written.`);
            }
            throw error;
          }
          if (expectedCandidate && modelId !== expectedCandidate) {
            throw refusal(`family ${target.family} candidate changed from "${expectedCandidate}" to "${modelId}". `
              + 'Run a fresh speed preview. Nothing written.');
          }
        } else {
          entry = rows.find(({ slug }) => slug === modelId);
        }
        if (!entry) {
          throw refusal(`unknown model "${modelId}". Available models: ${rows.map(({ slug }) => slug).join(', ') || '(empty catalogue)'}. Nothing written.`);
        }
        if (!entry.serviceTiers.length) {
          throw refusal(`model "${modelId}" has no accelerated tier. Nothing written.`);
        }
        tier = entry.serviceTiers.find(({ id }) => id === speed);
        if (!tier) {
          throw refusal(`speed "${speed}" is not supported by model "${modelId}". `
            + `Accelerated tiers: ${entry.serviceTiers.map(({ id }) => id).join(', ')}. Nothing written.`);
        }
        previousTarget = target;
        candidate = target.family ? modelId : undefined;
      }
      const after = { ...before };
      if (speed === 'unset') delete after.speed;
      else after.speed = speed;
      change = `${role}: ${describe(before)} -> ${describe(after, candidate)}`;
      if (before || speed !== 'unset') profiles[role] = after;
      return profiles;
    };
    if (speed !== 'unset' && confirmation === undefined) {
      transform(readProfiles(configPath));
      const confirmArg = candidate ? `confirm=${candidate}` : 'confirm';
      return {
        exitCode: 0,
        output: `Preview — ${change}\nCatalogue description: "${tier.description}"\n`
          + 'Credit multipliers: https://learn.chatgpt.com/docs/agent-configuration/speed\n'
          + `Run a second call ending in ${confirmArg} to apply: llm-bridge model speed ${role} ${speed} ${confirmArg}\nNothing written.`,
      };
    }
    await editRunConfig('models', transform, configPath);
    return {
      exitCode: 0,
      output: `${change}\nConfig file: ${configPath}\n`
        + 'Machine-wide: shared by every project on this machine, not per-project.',
    };
  } catch (error) {
    if (error.exitCode === 2) return failure(2, error.message);
    return failure(1, `cannot ${speed === 'unset' ? 'unset' : 'set'} speed: ${error?.message ?? String(error)}`);
  }
}
