/** Joins direct loopback deliveries with runner Git-read evidence for one review attempt. */
import { gitReadCallOperation, requiredGitReadOperations } from './git-read-witness.mjs';
import { judgeDirectDeliveries, witnessSummary } from './loopback-delivery-judge.mjs';

export function reviewLoopbackProof({ grant, cliName, token, observations, evidence, codexExit, timedOut }) {
  const required = requiredGitReadOperations(grant)?.map(({ operation }) => operation);
  if (!required?.length) return { proof: null, outcome: 'fail', reason: 'no-grant' };

  const obligations = required.map((operation) => ({
    key: operation,
    matchesCall({ name, args }) {
      if (name !== 'exec_command') return false;
      const cmd = Array.isArray(args?.cmd) ? args.cmd.join(' ') : args?.cmd;
      return typeof cmd === 'string' && gitReadCallOperation(cmd.trim(), { cliName, token, grant }) === operation;
    },
    witnesses: evidence.candidates.filter((candidate) => candidate.operation === operation),
    matchesWitness: (candidate) => candidate.operation === operation &&
      candidate.status === 'completed' && candidate.exitCode === 0,
  }));
  const { outcome, reason, deliveries } = judgeDirectDeliveries({
    observations, obligations, turnCompleted: evidence.turnCompleted, codexExit, timedOut,
  });

  // Plan_85 D44/D47 keep raw join material private and defer delivery credit until W4.
  const delivered = deliveries.filter((delivery) => delivery.outcome === 'pass').map(({ key }) => {
    const { witnesses, matchesWitness } = obligations.find((obligation) => obligation.key === key);
    const { bytes, sha256 } = witnessSummary(witnesses.find(matchesWitness));
    return { operation: key, output_bytes: bytes, output_sha256: sha256 };
  });
  const proof = {
    version: 2,
    required,
    missing: obligations.filter(({ witnesses }) => evidence.overflow || witnesses.length === 0).map(({ key }) => key),
    capture_lost: evidence.captureLost,
    delivery: 'unverified',
    delivered,
  };
  return { proof, outcome, reason };
}
