/** Builds and guards the reserved argv block that binds a carded launch to the enrolled recipient. */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RESERVED_KEYS = new Set([
  'model_provider', 'model_providers', 'openai_base_url', 'chatgpt_base_url',
  'forced_login_method', 'forced_chatgpt_workspace_id', 'cli_auth_credentials_store', 'profile',
]);

export function recipientPinArgs(workspaceUuid) {
  if (typeof workspaceUuid !== 'string' || !UUID.test(workspaceUuid)) {
    throw new TypeError('Recipient pins require a lowercase workspace UUID.');
  }
  return [
    '-c', 'model_provider=openai',
    '-c', 'forced_login_method=chatgpt',
    '-c', `forced_chatgpt_workspace_id=${workspaceUuid}`,
  ];
}

function isReservedOverride(value = '') {
  // TOML allows quoted key segments, so `"openai_base_url"=x` names the same key as the bare spelling.
  const segments = value.split('=', 1)[0].split('.')
    .map((segment) => segment.trim().replace(/^(["'])(.*)\1$/, '$2').trim());
  return RESERVED_KEYS.has(segments[0]);
}

export function competingRecipientOverrides(argv, pins) {
  const competing = [];
  let found = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--') break;
    // Plan_85 reserves one copy. Any further copy is scanned as ordinary overrides.
    if (!found && pins.length && pins.every((pin, offset) => pin === argv[index + offset])) {
      found = true;
      index += pins.length - 1;
    } else if (arg.startsWith('-p') || arg === '--profile' || arg.startsWith('--profile=')) {
      competing.push(index);
    } else if (arg === '-c' || arg === '--config') {
      if (isReservedOverride(argv[index + 1])) competing.push(index);
    } else if (arg.startsWith('--config=')) {
      if (isReservedOverride(arg.slice('--config='.length))) competing.push(index);
    } else if (arg.startsWith('-c')) {
      if (isReservedOverride(arg.slice(2).replace(/^=/, ''))) competing.push(index);
    }
  }
  // There is no argv index for a missing block.
  if (!found) competing.unshift(-1);
  return competing;
}
