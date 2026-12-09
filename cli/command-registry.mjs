/**
 * Lists commands and how each is invoked (Plan_71 D1, advice A1: registry-dispatch).
 * model -h refused help and global help omitted its actions (2026-09-29) because
 * dispatch and usage had separate sources. One registry keeps invocation and help together.
 */
import { CLI_NAMES } from '../src/home/lib/cli-names.mjs';
import { advice } from './advice.mjs';
import { diagnose, renderDoctor } from './doctor.mjs';
import { sandboxChecks } from './doctor-sandbox.mjs';
import { sessionLogCheck } from './doctor-session-log.mjs';
import { silenceCalibrationCheck } from './doctor-silence-calibration.mjs';
import { silenceWatchdogShadowCheck } from './doctor-silence-watchdog-shadow.mjs';
import { recoveryBudgetDriftCheck } from './doctor-recovery-budget-drift.mjs';
import { recoveryEnablingGatesCheck } from './doctor-recovery-enabling-gates.mjs';
import { adviseDeadlineCheck } from './doctor-advise-deadline.mjs';
import { probeContract } from './probe-contract.mjs';
import { resolveProbeTarget } from './probe-target.mjs';
import { brandStateDir } from '../src/home/lib/brand-home.mjs';
import { hook } from './hook.mjs';
import { GIT_READ_COMMAND } from './git-read.mjs';
import { guidance } from './guidance.mjs';
import { resolveHost } from './hosts.mjs';
import { install } from './install.mjs';
import { inventoryConfirm } from './inventory-confirm.mjs';
import { model } from './model.mjs';
import { projects } from './projects.mjs';
import { read } from './read.mjs';
import { handleReport, REPORT_EXPORT_HELP } from './report-export.mjs';
import { runCodex, runHelp } from './run-launcher.mjs';
import { runsMove } from './runs-move.mjs';
import { removeOldStore } from './runs-move-remove.mjs';
import { permissions } from './permissions.mjs';
import { settingsExport } from './settings-export.mjs';
import { prune } from './prune.mjs';
import { stop } from './stop.mjs';
import { unlock } from './unlock.mjs';
import { uninstall } from './uninstall.mjs';
import { purge } from './uninstall-purge.mjs';
import { update } from './update.mjs';

const CLI_NAME = CLI_NAMES[0];
const SETTINGS_SUMMARY = 'Print the settings.json entries this package writes on this host';
const SETTINGS_USAGE = `${CLI_NAME} settings export [--platform win32|linux] [--scope user|project] [--host <path>]`;

export function commandOptions(command, argv) {
  const options = {};
  const booleanFlags = command === 'install' || command === 'update' ? new Set(['--dry-run', '--force'])
    : command === 'uninstall' ? new Set(['--dry-run', '--purge'])
      : command === 'inventory' || command === 'runs' ? new Set(['--dry-run'])
      : command === 'doctor' ? new Set(['--probe-contract']) : new Set();
  const flagNames = new Map([
    ['--dry-run', 'dryRun'],
    ['--purge', 'purge'],
    ['--force', 'force'],
    ['--probe-contract', 'probeContract'],
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (booleanFlags.has(arg)) {
      options[flagNames.get(arg)] = true;
      continue;
    }
    if (command === 'runs') throw new Error(`unknown runs option "${arg}"`);
    if (arg !== '--scope' && arg !== '--host' && !(command === 'settings' && arg === '--platform') && !(command === 'doctor' && arg === '--probe-executable')) throw new Error(`unknown ${command} option "${arg}"`);
    const value = argv[index + 1];
    if (!value || value.startsWith('-')) throw new Error(`${arg} requires a value`);
    options[arg === '--scope' ? 'scope' : arg === '--host' ? 'host' : arg === '--platform' ? 'platform' : 'probeExecutable'] = value;
    index += 1;
  }
  return options;
}

export const COMMANDS = [GIT_READ_COMMAND,
  {
    name: 'install',
    summary: `Install ${CLI_NAME} into the selected Claude Code host`,
    usage: [`${CLI_NAME} install [--scope user|project] [--host <path>] [--dry-run] [--force]`],
    section: 'public',
    async handler(argv, io) {
      const options = commandOptions('install', argv);
      const host = resolveHost(options);
      const result = await install({ host, dryRun: options.dryRun, force: options.force });
      io.log(result.output);
      return result.exitCode;
    },
  },
  {
    name: 'update',
    summary: `Update a recorded ${CLI_NAME} installation`,
    usage: [`${CLI_NAME} update [--scope user|project] [--host <path>] [--dry-run] [--force]`],
    section: 'public',
    async handler(argv, io) {
      const options = commandOptions('update', argv);
      const host = resolveHost(options);
      const result = await update({ host, dryRun: options.dryRun, force: options.force });
      io.log(result.output);
      return result.exitCode;
    },
  },
  {
    name: 'permissions',
    summary: 'Show, add, or remove optional shell permission rules',
    usage: [`${CLI_NAME} permissions [add|remove] [--scope user|project] [--host <path>]`],
    section: 'public',
    actions: {
      add: {
        summary: 'Add optional shell permission rules',
        usage: [`${CLI_NAME} permissions add [--scope user|project] [--host <path>]`],
      },
      remove: {
        summary: 'Remove optional shell permission rules',
        usage: [`${CLI_NAME} permissions remove [--scope user|project] [--host <path>]`],
      },
    },
    async handler(argv, io) {
      let action;
      let optionArgs = argv;
      if (argv[0] && !argv[0].startsWith('-')) {
        action = argv[0];
        optionArgs = argv.slice(1);
      }
      if (action && !['add', 'remove'].includes(action)) {
        throw new Error(`unknown permissions action "${action}"`);
      }
      const options = commandOptions('permissions', optionArgs);
      const host = resolveHost(options);
      const result = await permissions({ host, action });
      io.log(result.output);
      return result.exitCode;
    },
  },
  {
    name: 'settings',
    summary: SETTINGS_SUMMARY,
    usage: [SETTINGS_USAGE],
    section: 'public',
    actions: {
      export: { summary: SETTINGS_SUMMARY, usage: [SETTINGS_USAGE] },
    },
    async handler(argv, io) {
      if (argv.length === 0) {
        io.log(`Usage: ${SETTINGS_USAGE}

${SETTINGS_SUMMARY}`);
        return 0;
      }
      if (argv[0] !== 'export') throw new Error(`unknown settings action "${argv[0]}"`);
      const options = commandOptions('settings', argv.slice(1));
      const platform = options.platform ?? process.platform;
      if (!['win32', 'linux'].includes(platform)) {
        io.error('--platform must be win32 or linux');
        return 2;
      }
      // OW-081 R3/R4: this asserts the host; foreign home and launcher paths cannot be predicted.
      if (platform !== process.platform) {
        io.error('The list depends on this host (home and launcher); run this command on the target host.');
        return 1;
      }
      io.log(await settingsExport({ host: resolveHost(options) }));
      return 0;
    },
  },
  {
    name: 'uninstall',
    summary: 'Remove installed files while preserving run artifacts',
    usage: [`${CLI_NAME} uninstall [--scope user|project] [--host <path>] [--dry-run] [--purge]`],
    section: 'public',
    async handler(argv, io) {
      const options = commandOptions('uninstall', argv);
      const host = resolveHost(options);
      const result = options.purge
        ? await purge({ host, dryRun: options.dryRun })
        : await uninstall({ host, dryRun: options.dryRun });
      io.log(result.output);
      return result.exitCode;
    },
  },
  {
    name: 'inventory',
    summary: 'Confirm that the recorded hosts are all the hosts using this home',
    usage: [`${CLI_NAME} inventory confirm [--scope user|project] [--host <path>] [--dry-run]`],
    section: 'public',
    async handler(argv, io) {
      if (argv[0] !== 'confirm') throw new Error(`unknown inventory action "${argv[0] ?? ''}"`);
      const options = commandOptions('inventory', argv.slice(1));
      const host = resolveHost(options);
      const result = await inventoryConfirm({ host, dryRun: options.dryRun });
      io.log(result.output);
      return result.exitCode;
    },
  },
  {
    name: 'runs',
    summary: 'Move run records into the package home (Plan_77)',
    usage: [`${CLI_NAME} runs move [--dry-run]`],
    section: 'public',
    actions: {
      move: {
        summary: 'Move run records into the package home (Plan_77)',
        usage: [`${CLI_NAME} runs move [--dry-run]`],
      },
    },
    async handler(argv, io) {
      if (argv[0] !== 'move') throw new Error(`unknown runs action "${argv[0] ?? ''}"`);
      const options = commandOptions('runs', argv.slice(1));
      const result = runsMove({ dryRun: options.dryRun });
      io.log(result.output);
      if (result.exitCode === 0 && result.oldStore) {
        const removal = await removeOldStore({ from: result.oldStore, to: result.homeRoot });
        io.log(removal.output);
        return removal.exitCode;
      }
      return result.exitCode;
    },
  },
  {
    name: 'doctor',
    summary: 'Diagnose the selected Claude Code host (--probe-contract measures on a live host)',
    usage: [`${CLI_NAME} doctor [--scope user|project] [--host <path>] [--probe-contract] [--probe-executable <path>]`],
    section: 'public',
    async handler(argv, io) {
      const options = commandOptions('doctor', argv);
      if (options.probeExecutable && !options.probeContract) throw new Error('--probe-executable requires --probe-contract');
      const host = resolveHost(options);
      // The probe runs BEFORE the diagnosis so the `hostContract` line below carries the verdict just
      // measured. Printing the diagnosis first and the measurement after would answer one question
      // twice in one output, with the older answer on top (Plan_52 D25).
      let probe = null;
      if (options.probeContract) {
        const target = resolveProbeTarget({ stateDir: brandStateDir(host.brandRoot), executable: options.probeExecutable });
        if (!target.error) io.log(`probe: target ${target.version} at ${target.executable} (${target.source})`);
        probe = await probeContract({ host, target });
        io.log(`probe: ${probe.message}`);
        for (const [name, verdict] of Object.entries(probe.dispatcher ?? {})) {
          io.log(`probe: ${name} ${verdict.result} — ${verdict.detail}`);
        }
      }
      const result = await diagnose({ host, sandbox: sandboxChecks, sessionLog: sessionLogCheck, silenceCalibration: silenceCalibrationCheck, silenceWatchdogShadow: silenceWatchdogShadowCheck, recoveryBudgetDrift: recoveryBudgetDriftCheck, recoveryEnablingGates: recoveryEnablingGatesCheck, adviseDeadline: adviseDeadlineCheck });
      io.log(renderDoctor(result));
      // An inconclusive probe wrote nothing and measured nothing; exiting 0 would let a failed
      // measurement pass silently in a script (Plan_52 D26).
      return probe && probe.state === 'inconclusive' ? 2 : result.exitCode;
    },
  },
  {
    name: 'run',
    summary: 'Start or attach to a delegated Codex run',
    usage: [`${CLI_NAME} run <runner options> --task-file <path>`],
    section: 'public',
    help: runHelp,
    async handler(argv, io) {
      return runCodex(argv);
    },
  },
  {
    name: 'model',
    summary: 'Show, set or list the models delegated roles run on',
    usage: [`${CLI_NAME} model`],
    section: 'public',
    actions: {
      list: {
        summary: 'List the live model catalogue',
        usage: [`${CLI_NAME} model list`],
      },
      set: {
        summary: 'Set the model and optional effort for a role',
        usage: [
          `${CLI_NAME} model set <role> <model> [effort]`,
          `${CLI_NAME} model set <role> --model <model> [--effort <effort>]`,
          `${CLI_NAME} model set <role> --family <family> [--effort <effort>]`,
        ],
      },
      unset: {
        summary: 'Unset the model override for a role',
        usage: [`${CLI_NAME} model unset <role>`],
      },
      speed: {
        summary: 'Preview, pin (confirm) or unpin the accelerated speed tier of a role',
        usage: [
          `${CLI_NAME} model speed <role> <tier>`,
          `${CLI_NAME} model speed <role> <tier> confirm`,
          `${CLI_NAME} model speed <role> unset`,
        ],
      },
    },
    async handler(argv, io) {
      const result = await model(argv);
      io.log(result.output);
      return result.exitCode;
    },
  },
  {
    name: 'advice',
    summary: 'Check an advice value using the installed bridge rules (read-only)',
    usage: [`${CLI_NAME} advice check <value> [--json]`],
    section: 'public',
    actions: {
      check: {
        summary: 'Check a label or advice run without changing its artifacts',
        usage: [`${CLI_NAME} advice check <value> [--json]`],
      },
    },
    handler: advice,
  },
  {
    name: 'projects',
    summary: 'List projects or runs from the run store',
    usage: [`${CLI_NAME} projects [<name>] [--json]`],
    section: 'public',
    async handler(argv, io) {
      const result = await projects(argv);
      io.log(result.output);
      return result.exitCode;
    },
  },
  {
    name: 'prune',
    summary: 'Remove archived transport, or purge selected run folders',
    usage: [
      `${CLI_NAME} prune <project> [<run>] [--purge] [--older-than <age>] [-f] [--json]`,
      `${CLI_NAME} prune --all-projects [--older-than <age>] [-f] [--json]`,
    ],
    section: 'public',
    async handler(argv, io) {
      const result = await prune(argv);
      io.log(result.output);
      return result.exitCode;
    },
  },
  {
    name: 'unlock',
    summary: 'Close running records whose runner is gone, or show the lifecycle lock',
    usage: [`${CLI_NAME} unlock [<project>|--all]`, `${CLI_NAME} unlock --lifecycle [--clear]`, `${CLI_NAME} unlock --rules [--clear]`],
    section: 'public',
    async handler(argv, io) {
      const result = await unlock(argv);
      io.log(result.output);
      return result.exitCode;
    },
  },
  {
    name: 'guidance',
    summary: "Print the package's detailed rules for one topic",
    usage: [`${CLI_NAME} guidance [<topic>]`],
    section: 'public',
    async handler(argv, io) {
      const result = await guidance(argv);
      if (result.exitCode === 2) io.error(result.output);
      else io.log(result.output);
      return result.exitCode;
    },
  },
  {
    name: 'read',
    summary: "Render a run's structured event stream",
    usage: [`${CLI_NAME} read <run>`],
    section: 'public',
    async handler(argv, io) {
      if (argv.length !== 1) {
        io.error(`${CLI_NAME} read requires exactly one run folder (full path or bare name).`);
        return 2;
      }
      const result = read({ run: argv[0] });
      io.log(result.output);
      return result.exitCode;
    },
  },
  {
    name: 'report',
    ...REPORT_EXPORT_HELP,
    section: 'public',
    actions: { export: REPORT_EXPORT_HELP },
    handler: handleReport,
  },
  {
    name: 'stop',
    summary: 'Stop a running Codex run and record FAIL',
    usage: [`${CLI_NAME} stop <run>`],
    section: 'public',
    async handler(argv, io) {
      if (argv.length !== 1) {
        io.error(`${CLI_NAME} stop requires exactly one run folder (full path or bare name).`);
        return 2;
      }
      const result = await stop({ run: argv[0] });
      io.log(result.output);
      return result.exitCode;
    },
  },
  {
    name: 'hook',
    summary: 'Dispatch a registered guard with stdin unchanged',
    usage: [`${CLI_NAME} hook <name>`],
    section: 'machine',
    async handler(argv, io) {
      return hook(argv, io);
    },
  },
];
