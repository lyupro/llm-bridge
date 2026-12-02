/** Prepares the recipient Codex home and verifies its managed rules before publishing enrollment. */
import { createHash } from 'node:crypto';
import { lstatSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { writeHomeBytesAtomic } from './atomic-json.mjs';
import { createHomeWriter } from './home-write.mjs';
import { beginRecipientEnrollment, publishRecipientEnrolling } from './recipient-store.mjs';

const ARTIFACT = 'recipient-rules';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function provisionError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

function checkRulesPath(rulesDirectory) {
  const generationDirectory = path.dirname(rulesDirectory);
  for (const directory of [path.dirname(generationDirectory), generationDirectory, rulesDirectory]) {
    // D14 checks each component before opening its child. On Windows lstat also reports junctions as links.
    const stats = lstatSync(directory, { throwIfNoEntry: false });
    if (!stats) break;
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw provisionError('ERECIPIENTPATH', `Recipient rules path requires a real directory: ${directory}`);
    }
  }
}

export async function prepareRecipientHome(homeRoot, {
  rulesBytes, workspaceUuid, recover, now, randomRevision,
}, operations = {}) {
  if (!Buffer.isBuffer(rulesBytes) || rulesBytes.length === 0) {
    throw provisionError('ERECIPIENTRULESBYTES', 'Recipient rules require a non-empty Buffer');
  }
  const preparing = await beginRecipientEnrollment(homeRoot, { workspaceUuid, recover, now, randomRevision });
  // Plan_85 D14 lease draining belongs here, after closing admission.
  try {
    const rulesDirectory = path.resolve(homeRoot, preparing.home, 'rules');
    checkRulesPath(rulesDirectory);

    const file = path.join(rulesDirectory, 'llm-bridge.rules');
    const rulesSha256 = sha256(rulesBytes);
    writeHomeBytesAtomic(createHomeWriter({ root: homeRoot }), ARTIFACT, file, rulesBytes, operations);

    const readFile = operations.readFile ?? fs.readFile;
    if (sha256(await readFile(file)) !== rulesSha256) {
      throw provisionError('ERECIPIENTRULESMISMATCH', 'Published recipient rules did not match the packaged bytes');
    }
    return await publishRecipientEnrolling(homeRoot, { revision: preparing.revision, rulesSha256, now });
  } catch (error) {
    if (typeof error?.code === 'string') throw error;
    throw provisionError('ERECIPIENTPROVISION', 'Could not prepare the recipient home', error);
  }
}
