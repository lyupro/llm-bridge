/**
 * Locates the raw task body in the bytes of the order file as they were first read.
 *
 * OW-098 D30 (2026-12-10): the receipt's `taskBodySha256` must hash the file body exactly as
 * written, but the header parser decodes the file and normalizes line endings, so the body
 * offset is recomputed here from the parser's own count of recognized header lines.
 */
const CR = 0x0d;
const LF = 0x0a;

export function sliceTaskBodyBytes(fileBytes, headerLineCount) {
  // OW-098 D30: count the parser's recognized lines in the original bytes. With no
  // header the offset stays at zero, even if the decoded parser skipped a BOM.
  let offset = 0;
  for (let line = 0; line < headerLineCount; line++) {
    while (offset < fileBytes.length && fileBytes[offset] !== CR && fileBytes[offset] !== LF) {
      offset++;
    }
    if (fileBytes[offset] === CR && fileBytes[offset + 1] === LF) offset++;
    if (offset < fileBytes.length) offset++;
  }
  return fileBytes.subarray(offset);
}
