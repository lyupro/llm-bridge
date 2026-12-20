/** OW-074 D3: verifies overload history and the model ordered for a fresh retry. */
import fs from 'node:fs';
import path from 'node:path';
import { finishedCapacitySilence } from '../meta/capacity-silence.mjs';
import { readJson } from '../meta/paths.mjs';
import { isRecordedStatus, RECORDED_STATUS } from './recorded-statuses.mjs';

function knownRetryModel(model) {
  return typeof model === 'string' && model.length > 0 && model === model.trim() &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(model) ? model : null;
}

function overload(runDir, meta) {
  return meta.status === RECORDED_STATUS.CAPACITY || Boolean(finishedCapacitySilence(runDir, meta));
}

function predecessorDirectory(runsRootPath, predecessor, runDir) {
  if (typeof predecessor !== 'string' || !predecessor || predecessor === '.' || predecessor === '..' ||
      /[\\/:\p{Cc}]/u.test(predecessor)) return null;
  const directory = path.join(runsRootPath, predecessor);
  try {
    // A linked folder or another spelling of the named folder does not prove a distinct pass.
    return fs.lstatSync(directory).isDirectory() &&
      fs.realpathSync.native(directory) !== fs.realpathSync.native(runDir) ? directory : null;
  } catch {
    return null;
  }
}

export function overloadRetryRefusal(refuse, runsRootPath, status, runDir, meta, nextProfile) {
  if (!overload(runDir, meta)) return null;
  // OW-074 D3: inspect only the exact retry link. A second overload takes precedence over model proof.
  if (Object.hasOwn(status, 'retry_of')) {
    const predecessor = status.retry_of;
    const previousDirectory = predecessorDirectory(runsRootPath, predecessor, runDir);
    const previousMeta = previousDirectory && readJson(path.join(previousDirectory, 'meta.json'));
    if (!isRecordedStatus(previousMeta?.status)) {
      return refuse('capacity-evidence-missing', { predecessor: JSON.stringify(predecessor) });
    }
    const previousStatus = readJson(path.join(previousDirectory, 'status.json'));
    if (String(previousStatus?.order_id ?? '').trim() === String(status.order_id).trim() &&
        overload(previousDirectory, previousMeta)) {
      return refuse('capacity-repeated', {});
    }
  }
  if (meta.status === RECORDED_STATUS.CAPACITY) return null;
  // OW-074 D3: a grant reason and changes to effort or speed cannot prove a different model.
  const failedModel = knownRetryModel(meta.profile?.model);
  const nextModel = nextProfile?.model_source === 'family-unresolved' ? null : knownRetryModel(nextProfile?.model);
  return failedModel && nextModel && failedModel !== nextModel
    ? null : refuse('capacity-then-silence', { failedModel, nextModel });
}
