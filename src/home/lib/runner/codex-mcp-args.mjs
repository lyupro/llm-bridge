/** Builds the single Codex MCP override and the names needed for the launch status. */
import { unsafeForCmd } from './codex-spawn-spec.mjs';

export function buildCodexMcpArgs(names, keepNames) {
  if ((names !== 'unavailable' && !Array.isArray(names)) || !Array.isArray(keepNames)) {
    throw new TypeError('Expected MCP names or unavailable, and a list of MCP names to keep');
  }
  const args = [];
  const unknownNames = [];
  const unpassableNames = [];
  if (names === 'unavailable') return { args, unknownNames, unpassableNames };

  const defined = new Set(names);
  const keep = new Set(keepNames);
  const overrides = [];
  for (const name of [...defined].sort()) {
    // An override for a kept server could change the operator's personal enabled setting.
    if (keep.has(name)) continue;
    if (/['\x00-\x1f\x7f-\x9f]/.test(name) || unsafeForCmd([name]) !== undefined) {
      unpassableNames.push(name);
    } else {
      overrides.push(`'${name}'={enabled=false}`);
    }
  }
  for (const name of [...keep].sort()) {
    if (!defined.has(name)) unknownNames.push(name);
  }
  // OW-140 D1: one inline table merges with the personal file; dotted overrides reject quoted keys.
  if (overrides.length > 0) args.push('-c', `mcp_servers={${overrides.join(',')}}`);
  return { args, unknownNames, unpassableNames };
}
