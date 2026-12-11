/** Builds the transient provider argv for one review loopback observer. */
import { validateRunConfig } from '../config-validate.mjs';
import { competingRecipientOverrides, recipientPinArgs } from './recipient-pins.mjs';

const PROVIDER = 'llmbridge';
const WORKSPACE_KEY = 'forced_chatgpt_workspace_id=';
const COMPRESSION_OVERRIDE = /^((?:--config=|-c=?)?\s*)(?:features|"features"|'features')\s*\.\s*(?:enable_request_compression|"enable_request_compression"|'enable_request_compression')(?=\s*(?:=|$))/;

function routeError(code) {
  return Object.assign(new Error(code), { code });
}

export function observerProviderArgs({ port, pins }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw routeError('EREVIEW_OBSERVER_PORT');

  const workspaceUuid = pins?.workspaceUuid;
  let forcedArgs = [];
  if (workspaceUuid !== undefined) {
    try {
      // D50 replaces the pin's provider selection while keeping its two forced settings.
      forcedArgs = recipientPinArgs(workspaceUuid).slice(2);
    } catch {
      throw routeError('EREVIEW_OBSERVER_PINS');
    }
  }

  return [
    '-c', `model_provider=${PROVIDER}`,
    '-c', `model_providers.${PROVIDER}.name=${PROVIDER}`,
    '-c', `model_providers.${PROVIDER}.base_url=http://127.0.0.1:${port}`,
    '-c', `model_providers.${PROVIDER}.wire_api=responses`,
    '-c', `model_providers.${PROVIDER}.requires_openai_auth=true`,
    '-c', `model_providers.${PROVIDER}.supports_websockets=false`,
    '-c', 'features.enable_request_compression=false',
    ...forcedArgs,
  ];
}

function findRecipientPins(args) {
  for (let end = 5; end < args.length; end++) {
    const assignment = args[end];
    if (!assignment.startsWith(WORKSPACE_KEY)) continue;
    const workspaceUuid = assignment.slice(WORKSPACE_KEY.length);
    let block;
    try {
      block = recipientPinArgs(workspaceUuid);
    } catch {
      continue;
    }
    const start = end + 1 - block.length;
    if (block.every((arg, offset) => args[start + offset] === arg)) return { start, block, workspaceUuid };
  }
  return { start: 0, block: [] };
}

export function routeThroughObserver({ args, upstream, port }) {
  try {
    validateRunConfig('review route', { reviewUpstream: upstream });
  } catch {
    // D50 revalidates the frozen upstream without exposing it through the config diagnostic.
    throw routeError('EREVIEW_OBSERVER_UPSTREAM');
  }

  // D50 needs these settings parsed as options, so a positional-options delimiter is unsafe too.
  if (args.at(-1) !== '-' || args.includes('--')) throw routeError('EREVIEW_OBSERVER_STDIN');

  const { start, block, workspaceUuid } = findRecipientPins(args);
  // D50 also owns compression. Alias that one dotted key for the existing guard, which
  // recognizes reserved provider keys and their flag spellings. Only the scan sees the alias.
  const scanArgs = args.map((arg) => arg.replace(COMPRESSION_OVERRIDE, '$1model_provider'));
  if (competingRecipientOverrides(scanArgs, block).some((index) => index >= 0)) {
    throw routeError('EREVIEW_OBSERVER_OVERRIDE');
  }

  const observerArgs = observerProviderArgs({ port, pins: { workspaceUuid } });
  return [...args.slice(0, start), ...args.slice(start + block.length, -1), ...observerArgs, '-'];
}
