/**
 * Unified diff of one file change. The changed region is the text between the common prefix and the common suffix
 * of the two versions, which is one hunk: a single-value edit changes one contiguous region. Context is `context` lines.
 */

export function unifiedDiff(file: string, before: string, after: string, context = 3): string {
  if (before === after) {
    return "";
  }
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const ctxStart = Math.max(0, start - context);
  const ctxEndA = Math.min(a.length, endA + context);
  const ctxEndB = Math.min(b.length, endB + context);

  const body: string[] = [];
  for (let i = ctxStart; i < start; i += 1) {
    body.push(` ${a[i]}`);
  }
  for (let i = start; i < endA; i += 1) {
    body.push(`-${a[i]}`);
  }
  for (let i = start; i < endB; i += 1) {
    body.push(`+${b[i]}`);
  }
  for (let i = endA; i < ctxEndA; i += 1) {
    body.push(` ${a[i]}`);
  }

  const oldCount = ctxEndA - ctxStart;
  const newCount = ctxEndB - ctxStart;
  return [
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${ctxStart + 1},${oldCount} +${ctxStart + 1},${newCount} @@`,
    ...body,
  ].join("\n");
}
