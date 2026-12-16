/** Finds repository file addresses in lines of prose. */

const SUFFIX = /:\d+(?:-\d+)?(?![\p{L}\p{N}_:\d-])/u;
const QUOTED = /`([^`\r\n]+:\d+(?:-\d+)?)`|"([^"\r\n]+:\d+(?:-\d+)?)"|'([^'\r\n]+:\d+(?:-\d+)?)'/u;
const URL_TAIL = /:\/\/\S*/u;
const UNQUOTED_PARTS = new RegExp(`${URL_TAIL.source}|${SUFFIX.source}|\\s+`, 'gu');
const PARTS = new RegExp(`${QUOTED.source}|${UNQUOTED_PARTS.source}`, 'gu');
const DELIMITERS = /<=>|->|<-|=>|<=|[()[\]{}<>"'`‘’“”«»,;=|*←→↔↑↓↕⇐⇒⇔–—]/gu;
const LEADING_DELIMITERS = new RegExp(`^(?:${DELIMITERS.source})+`, 'u');
const SPACE = /\s/u;
const DIRECTORY = /[/\\]/u;

const MAX_WORDS = 8;
const MAX_EXTENSIONS = 64;
const MAX_CUTS = 64;
const MAX_LOOKBACK = 4096;

export function createAddressFinder(isFile) {
  let extensionsLeft = MAX_EXTENSIONS;
  let cutsLeft = MAX_CUTS;
  const triedExtensions = new Map();

  function extend(line, runStart, suffixStart, boundary, runExists) {
    const limit = Math.max(boundary, suffixStart - MAX_LOOKBACK);
    let wordStart = runStart;
    for (let words = 0; words < MAX_WORDS; words++) {
      let wordEnd = wordStart;
      while (wordEnd > limit && SPACE.test(line[wordEnd - 1])) wordEnd--;
      if (wordEnd <= limit) break;
      wordStart = wordEnd;
      while (wordStart > limit && !SPACE.test(line[wordStart - 1])) wordStart--;
      if (wordStart === limit && limit > boundary && !SPACE.test(line[limit - 1])) break;

      const word = line.slice(wordStart, wordEnd);
      if (runExists && words === 0 && !DIRECTORY.test(word)) break;
      const leading = word.match(LEADING_DELIMITERS)?.[0].length ?? 0;
      const candidate = line.slice(wordStart + leading, suffixStart);
      // Reusing a checked spelling spends no new probe and keeps repeated addresses consistent.
      if (!triedExtensions.has(candidate)) {
        if (extensionsLeft === 0) break;
        extensionsLeft--;
        triedExtensions.set(candidate, isFile(candidate));
      }
      if (triedExtensions.get(candidate)) return candidate;
    }
    return null;
  }

  function resolveRun(line, start, end, boundary) {
    // OW-137 (letters of 2026-12-13 and 2026-12-14): prioritize the complete spelling so
    // punctuation in a filename cannot hide a missing file or redirect a citation to another file.
    const run = line.slice(start, end);
    if (isFile(run)) return extend(line, start, end, boundary, true) ?? run;

    const cuts = [...run.matchAll(DELIMITERS)].map(({ 0: delimiter, index }) => index + delimiter.length);
    const afterLastDelimiter = cuts.pop() ?? 0;
    // OW-137 acceptance: 300 comma lists of 20 words cost 6002 file-system calls. Earlier cuts share one
    // limit per answer; the text after the last delimiter is always tried, so the limit hides no claim.
    for (const cut of cuts) {
      if (cutsLeft === 0) break;
      if (cut === run.length || run.length - cut > MAX_LOOKBACK) continue;
      cutsLeft--;
      const candidate = run.slice(cut);
      if (isFile(candidate)) return candidate;
    }
    const last = run.slice(afterLastDelimiter);
    if (afterLastDelimiter > 0 && last && isFile(last)) return last;
    return extend(line, start, end, boundary, false) ?? last;
  }

  function* quotedAddresses(address) {
    const file = address.slice(0, address.lastIndexOf(':'));
    const hasUrl = file.includes('://');
    if (hasUrl || !isFile(file)) {
      // Plan_59 D3 preserves a quoted path with spaces and splits prose quoting several citations.
      const embedded = [...lineAddresses(address, UNQUOTED_PARTS)];
      if (hasUrl || embedded.length > 1 || (embedded.length === 1 && !/^[^\s]*[/\\]/u.test(address))) {
        yield* embedded;
        return;
      }
    }
    yield address;
  }

  function* lineAddresses(line, pattern) {
    let boundary = 0;
    let runStart = 0;
    for (const match of line.matchAll(pattern)) {
      const [part, backticked, doubleQuoted, singleQuoted] = match;
      const end = match.index + part.length;
      const quoted = backticked ?? doubleQuoted ?? singleQuoted;
      if (quoted !== undefined) {
        yield* quotedAddresses(quoted);
        boundary = runStart = end;
      } else if (part.startsWith('://')) {
        boundary = runStart = end;
      } else if (SPACE.test(part[0])) {
        runStart = end;
      } else if (match.index > runStart) {
        const file = resolveRun(line, runStart, match.index, boundary);
        if (file) yield file + part;
        boundary = runStart = end;
      }
    }
  }

  return function* addressesIn(value) {
    for (const line of value.split(/\r\n|[\r\n\u2028\u2029]/u)) {
      yield* lineAddresses(line, PARTS);
    }
  };
}
