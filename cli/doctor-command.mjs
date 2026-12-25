/** Wires the public doctor checks and the optional live contract probe. */
import { brandStateDir } from '../src/home/lib/brand-home.mjs';
import { startStartupDeadline } from '../src/home/lib/runner/startup-timing.mjs';
import { diagnose, renderDoctor } from './doctor.mjs';
import { sandboxChecks } from './doctor-sandbox.mjs';
import { sessionLogCheck } from './doctor-session-log.mjs';
import { silenceCalibrationCheck } from './doctor-silence-calibration.mjs';
import { silenceWatchdogShadowCheck } from './doctor-silence-watchdog-shadow.mjs';
import { recoveryBudgetDriftCheck } from './doctor-recovery-budget-drift.mjs';
import { recoveryEnablingGatesCheck } from './doctor-recovery-enabling-gates.mjs';
import { adviseDeadlineCheck } from './doctor-advise-deadline.mjs';
import { resolveHost } from './hosts.mjs';
import { probeContract } from './probe-contract.mjs';
import { resolveProbeTarget } from './probe-target.mjs';

export async function doctorCommand(options, io) {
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
  const deadline = startStartupDeadline();
  const result = await diagnose({
    host,
    reconcileCatalog: true,
    sandbox: (input) => sandboxChecks({ ...input, deadline }),
    sessionLog: sessionLogCheck,
    silenceCalibration: silenceCalibrationCheck,
    silenceWatchdogShadow: silenceWatchdogShadowCheck,
    recoveryBudgetDrift: recoveryBudgetDriftCheck,
    recoveryEnablingGates: recoveryEnablingGatesCheck,
    adviseDeadline: adviseDeadlineCheck
  });
  io.log(renderDoctor(result));
  // An inconclusive probe wrote nothing and measured nothing; exiting 0 would let a failed
  // measurement pass silently in a script (Plan_52 D26).
  return probe && probe.state === 'inconclusive' ? 2 : result.exitCode;
}
