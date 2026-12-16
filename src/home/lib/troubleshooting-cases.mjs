/** Registers stable troubleshooting case ids and titles for OW-092 D2. Never reuse or renumber an id. */
export const TROUBLESHOOTING_CASES = Object.freeze([
  Object.freeze({ id: 'T01', title: 'Sandbox refuses to write a file inside scope' }),
  Object.freeze({ id: 'T02', title: 'Every run fails with `apply deny-read ACLs` after a crash' }),
  Object.freeze({ id: 'T03', title: 'A Windows administrator prompt appears during a check or run' }),
  Object.freeze({ id: 'T04', title: 'An advise pass hits its deadline after going silent early' }),
  Object.freeze({ id: 'T05', title: 'Git refuses the repository as dubious ownership' }),
  Object.freeze({ id: 'T06', title: 'The host refuses the launch before the runner starts' }),
  Object.freeze({ id: 'T07', title: 'The repository root is the Codex home on Windows' }),
  Object.freeze({ id: 'T08', title: 'The dispatcher gate cannot read the order from the host transcript' }),
]);
