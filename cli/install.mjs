/** Installs llm-bridge files into the Claude and brand roots with conflict-safe idempotency. */
import fs from 'node:fs/promises';
import {
  buildInstallPlan,
  fileFingerprint,
  HOOK_DEFINITIONS,
  installedHookPath,
  packageInfo,
  recordFileKey,
  readInstallRecord,
  recordMatchesPackage,
  rulesPlan,
  seedPlan,
  writeInstallRecord,
} from './manifest.mjs';
import { copyPlannedFile, planHomeWriter, targetMatches } from './copy.mjs';
import { hookTargets, recordHasHooks } from './hook-targets.mjs';
import { fingerprintFor, readInstallRecordFile } from './install-record.mjs';
import { ownImageStampCurrent } from './install-owners.mjs';
import { hasOwnPending, pendingOutput, publishPending } from './install-pending.mjs';
import { syncOtherOwners } from './owner-sync-apply.mjs';
import { ownerRecord } from './owner-record.mjs';
import {
  commandFor,
  formatHookFieldDrift,
  inspectHook,
  mergeHook,
  withSettingsRun,
} from './settings-merge.mjs';
import { withLifecycle } from './lifecycle-transaction.mjs';
import { withRulesDirLock } from './rules-dir-lock.mjs';
import { addRulesOwner, readRulesRegistry } from './rules-owners.mjs';
import {
  addPermissionRules,
  inspectPermissions,
  retireCurrentPermissionRules,
  retiredPermissionLines,
  retirePermissionRules,
} from './permissions.mjs';
import { contractStatus, readHostContract } from './host-contract.mjs';
import { readHostObservations } from '../src/home/lib/host-observations.mjs';
import { brandStateDir } from '../src/home/lib/brand-home.mjs';
import { sessionHostVersions } from './session-hosts.mjs';
import { readRunConfig, retentionNotice } from '../src/home/lib/run-config.mjs';
import { askTransition, detectTransition, transitionOutcome } from './inventory-transition.mjs';

const WARNING = '\u001b[33m';
const RESET = '\u001b[0m';

async function targetExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

function retentionLine(host) {
  const notice = retentionNotice(readRunConfig(host.brandConfigPath));
  return notice.enabled ? `${WARNING}${notice.text}${RESET}` : notice.text;
}

function retentionOutput(line, output) {
  return `${output}\n${line}`;
}

function contractOutput(status, output) {
  return status.state === 'verified' ? output : `${output}\n${status.message}`;
}

function naturalList(items) {
  if (items.length < 2) return items.join('');
  return items.length === 2
    ? items.join(' and ')
    : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

function hookSummary(targets) {
  const counts = new Map();
  for (const { definition } of targets) {
    counts.set(definition.event, (counts.get(definition.event) || 0) + 1);
  }
  const events = [...counts].map(([event, count]) => `${count} ${event}`);
  return `${targets.length} hooks: ${naturalList(events)}`;
}

function permissionOutput(result, settingsPath) {
  if (result.dryRun) return `Would evaluate permission rules in ${settingsPath}; settings unchanged.`;
  if (result.added > 0) {
    return `Granted ${result.added} of ${result.total} permission rule(s) in ${settingsPath} so the host runs the package command without asking.`;
  }
  // Zero granted is the good outcome only when the whole set is there. Saying "all are in place"
  // off the count of what was added would state the opposite of the truth on a host someone had
  // edited by hand, and permission windows are exactly what the operator would then not understand.
  if (result.present < result.total) {
    return `${result.present} of ${result.total} permission rules are in place in ${settingsPath}; run llm-bridge install --force to restore the rest.`;
  }
  return `All ${result.total} permission rules are already in place in ${settingsPath}, so the host runs the package command without asking.`;
}

async function ownerSyncOutput(host, { packageRoot, env, dryRun }, output) {
  const ownerSync = await syncOtherOwners(host, { packageRoot, env, dryRun });
  // Update reads ownerSync to tell "another owner lags" from "this host failed" (Plan_65 B13e2d).
  return {
    exitCode: ownerSync.complete ? 0 : 1,
    output: ownerSync.lines.length ? `${output}\n${ownerSync.lines.join('\n')}` : output,
    ownerSync,
  };
}

async function installInRun(options = {}) {
  const {
    host,
    dryRun = false,
    force = false,
    packageRoot,
    env = process.env,
    contractRecord,
    hostVersion,
    observations,
    inventoryTransition,
    pendingCommand = 'install',
  } = options;
  const transitionState = inventoryTransition === undefined
    ? await detectTransition(host) : inventoryTransition;
  const { transition, homeHadImage, inventory: suppliedInventory } = transitionState;
  let inventory = suppliedInventory;
  // Validate the shared registry before writes; package removal on a broken registry left the host without its watchdog.
  await readRulesRegistry(host);
  const configuredRetentionLine = retentionLine(host);
  const hostObservations = observations === undefined
    ? readHostObservations({ stateDir: brandStateDir(host.brandRoot) }) : observations;
  const observedVersion = sessionHostVersions(hostObservations)[0] ?? null;
  const currentHostVersion = hostVersion === undefined ? observedVersion : hostVersion;
  let hostContract = contractStatus({
    record: contractRecord === undefined ? await readHostContract(host) : contractRecord,
    version: currentHostVersion,
  });
  const noObservedHostMessage = currentHostVersion === null
    ? 'Host contracts are judged once a session has run a shell command; then run llm-bridge doctor.' : null;
  if (noObservedHostMessage) hostContract = { ...hostContract, message: noObservedHostMessage };
  const plan = await buildInstallPlan(host, packageRoot);
  const { writer, idFor: copyId } = planHomeWriter(host.brandRoot, plan);
  const rule = { ...rulesPlan(host, packageRoot), processing: 'copy' };
  const currentPackage = await packageInfo(packageRoot);
  const record = await readInstallRecord(host);
  const rawRecord = await readInstallRecordFile(host);
  const targets = hookTargets(host, env);
  for (const target of targets) {
    if (!plan.some((item) => item.root === 'brand' && item.relativeToRoot === target.relative)) {
      throw new Error(`install plan does not contain hooks/${target.definition.file}`);
    }
  }
  const inspectedHooks = await Promise.all(targets.map(({ spec }) =>
    inspectHook(host.settingsPath, spec)));
  const hookEdits = inspectedHooks.flatMap((state, index) => {
    const { definition } = targets[index];
    return state.fieldDrift.length
      ? [`\nKept your edit to the ${definition.event} hook ${definition.name}: ${formatHookFieldDrift(state.fieldDrift)}.`]
      : [];
  }).join('');
  const states = await Promise.all(plan.map(async (item) => ({
    item,
    exists: await targetExists(item.target),
    matches: await targetMatches(item, host.brandRoot),
    fingerprint: await fileFingerprint(item.target),
  })));
  const ruleState = {
    item: rule,
    exists: await targetExists(rule.target),
    matches: await targetMatches(rule, host.brandRoot),
    fingerprint: await fileFingerprint(rule.target),
  };
  const conflicts = [
    ...states.filter((state) => state.exists && !state.matches
      && (!record || (record.fingerprints
        && fingerprintFor(record, state.item) !== state.fingerprint))),
    ...(ruleState.exists && !ruleState.matches
      && (!record?.rules || record.rules.fingerprint !== ruleState.fingerprint) ? [ruleState] : []),
  ];
  if (conflicts.length && !force) {
    const files = conflicts.map(({ item }) => `  ${item.relativeToRoot || item.name}`).join('\n');
    return {
      exitCode: 1,
      output: contractOutput(hostContract, retentionOutput(configuredRetentionLine, `Conflicting files:\n${files}\nRun install again with --force to overwrite them.`)),
    };
  }

  if (inventoryTransition === undefined && transition && !dryRun) {
    inventory = await askTransition(host, options);
    if (inventory === 'cancel') {
      return { exitCode: 130, output: 'Cancelled; nothing was changed.' };
    }
  }

  const changedFiles = states.filter((state) => !state.matches);
  const changedRule = !ruleState.matches;
  const sameRecord = recordMatchesPackage(record, plan, currentPackage,
    new Map(states.map((state) => [recordFileKey(state.item), state.fingerprint])),
    { path: rule.target, fingerprint: ruleState.fingerprint });
  // D11: the command doctor recommends must clear its warning about this host's image stamp.
  if (!hasOwnPending(rawRecord, host) && !transition && !changedFiles.length && !changedRule && inspectedHooks.every((state) => state.current)
    && recordHasHooks(record, targets) && sameRecord && ownImageStampCurrent(rawRecord, host)) {
    const retirementLines = await retireCurrentPermissionRules(host.settingsPath, { dryRun });
    const lines = ['llm-bridge is already installed; nothing to do.', ...retirementLines];
    if (!dryRun) {
      await addRulesOwner(host);
      // Report active grants without restoring any the operator removed.
      const permissionResult = await inspectPermissions(host.settingsPath);
      lines.push(permissionOutput(permissionResult, host.settingsPath));
    }
    return ownerSyncOutput(host, { packageRoot, env, dryRun },
      contractOutput(hostContract, retentionOutput(configuredRetentionLine, lines.join('\n') + hookEdits)));
  }

  if (dryRun) {
    const lines = changedFiles.map(({ item, exists }) =>
      `${exists ? 'Would overwrite' : 'Would create'} ${item.root}/${item.relativeToRoot}`);
    if (changedRule) {
      lines.push(`${ruleState.exists ? 'Would overwrite' : 'Would create'} ${rule.target}`);
    }
    inspectedHooks.forEach((state, index) => {
      const { definition, registration } = targets[index];
      lines.push(state.present && !state.current
        ? `Would rewrite ${definition.event} hook ${definition.name} for matcher ${definition.matcher} to ${registration.form} command: ${registration.reason}.`
        : state.present
          ? `${definition.event} hook is already registered (${registration.form} command).`
        : `Would register ${definition.event} hook ${definition.name} for matcher ${definition.matcher} with ${registration.form} command.`);
    });
    if (transition) lines.push(`A real run would ask whether this host is the only one using ${host.brandRoot}.`);
    const retired = await retirePermissionRules(host.settingsPath, { dryRun });
    lines.push(...retiredPermissionLines(retired, { dryRun }));
    lines.push('Would write installation record in the brand root.');
    return ownerSyncOutput(host, { packageRoot, env, dryRun },
      contractOutput(hostContract, retentionOutput(configuredRetentionLine, lines.join('\n') + hookEdits)));
  }

  // Plan_83 D4/D5: nested install keeps update's original intent and leaves completion to update.
  if (pendingCommand !== 'update' || !hasOwnPending(rawRecord, host)) {
    await publishPending(host, pendingCommand, currentPackage);
  }
  // Claim ownership of the shared rules file before copying anything. Claiming it last meant a
  // failure at that step left a fully installed host absent from the registry, and the next
  // uninstall elsewhere would then delete the rules out from under it.
  await addRulesOwner(host);
  for (const { item } of changedFiles) {
    await copyPlannedFile(item, host.brandRoot, { writer, id: copyId(item) });
  }
  if (changedRule) await copyPlannedFile(rule, host.brandRoot, { writer, id: copyId(rule) });
  // Seeded files are written once and then belong to the operator: an existing one is left
  // exactly as it is, including under --force, because --force is about our files, not theirs.
  for (const seed of seedPlan(host, packageRoot)) {
    if (!(await targetExists(seed.target))) {
      await copyPlannedFile(seed, host.brandRoot, { writer, id: copyId(seed) });
    }
  }
  const hookResults = [];
  for (const { spec } of targets) hookResults.push(await mergeHook(host.settingsPath, spec));
  // Uninstall has always removed these rules, and install never granted them — so removal took
  // away what installation never gave. Without the rule the host refuses the package command,
  // and the 2026-08-15 `cartoons-r136-scout-lock-scope` order shows what a dispatcher does next:
  // it goes looking for a way around, down to the absolute path to run-codex.mjs that Plan_41
  // removed. The rule follows the scope of the install, because host.settingsPath already is the
  // scope — a --scope project install must not reach into the operator's global config.
  const retired = await retirePermissionRules(host.settingsPath);
  const permissionResult = await addPermissionRules(host.settingsPath);
  const retirementLines = retiredPermissionLines(retired, { dryRun });
  const row = await ownerRecord({ plan, rule, targets, hookResults, prior: record, currentPackage });
  await writeInstallRecord(host, row, { homeHadImage, inventory, completes: pendingCommand === 'install' });
  const transitionLine = transition ? `\n${transitionOutcome(host, inventory)}` : '';
  const result = await ownerSyncOutput(host, { packageRoot, env, dryRun }, contractOutput(
    hostContract,
    retentionOutput(
      configuredRetentionLine,
      [`Installed ${plan.length} files and the Codex rules file, and registered ${hookSummary(targets)}.`,
        ...retirementLines, `${permissionOutput(permissionResult, host.settingsPath)}${transitionLine}${hookEdits}`].join('\n'),
    ),
  ));
  if (retirementLines.length) result.retirementLines = retirementLines;
  return result;
}

export async function install(options = {}) {
  const host = options?.host;
  if (!host?.settingsPath) return installInRun(options);
  const run = async () => {
    const result = await installInRun(options);
    return options.pendingCommand === 'update' ? result : pendingOutput(host, result);
  };
  if (options.dryRun === true) return withSettingsRun(host.settingsPath, run);
  // Plan_83 D2 / OW-086, risk r2: home before rules; never take another home's lock inside.
  return withLifecycle(
    host,
    'install',
    () => withRulesDirLock(host, 'install',
      () => withSettingsRun(host.settingsPath, run),
      { ticket: options.rulesTicket }),
    { ticket: options.lifecycleTicket, waitMs: options.lifecycleWaitMs, createHome: true },
  );
}
