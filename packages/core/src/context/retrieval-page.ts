export interface RetrievalPageOptions {
  offset?: unknown;
  maxCharacters?: unknown;
  startLine?: unknown;
  endLine?: unknown;
  query?: unknown;
}

export interface RetrievalSourceRange {
  /** Half-open character offsets within this page's content. */
  pageStart: number;
  pageEnd: number;
  /** Half-open UTF-16 offsets in the immutable original. */
  sourceStart: number;
  sourceEnd: number;
  startLine: number;
  endLine: number;
}

export interface RetrievalPage {
  content: string;
  offset: number;
  nextOffset: number | null;
  totalChars: number;
  originalChars: number;
  hasMore: boolean;
  selection: "original" | "lines" | "query";
  sourceRanges: RetrievalSourceRange[];
  sourceRangesTruncated: boolean;
  notice: string;
}

interface SourceSpan {
  start: number;
  end: number;
}

interface SelectedSpan extends SourceSpan {
  selectedStart: number;
  selectedEnd: number;
  /** Query gaps are explanatory separators, not bytes from the source. */
  separator?: string;
}

const MAX_PAGE = 30_000;
const DEFAULT_PAGE = 12_000;
const QUERY_GAP = "\n[Orchize query gap: nonmatching source lines omitted]\n";
const MAX_SOURCE_RANGES = 128;

function integer(value: unknown, fallback: number, minimum: number, maximum: number): number {
  const numeric = Number(value ?? fallback);
  return Number.isFinite(numeric)
    ? Math.min(maximum, Math.max(minimum, Math.floor(numeric)))
    : fallback;
}

function lineOffsets(original: string): number[] {
  const starts = [0];
  let position = original.indexOf("\n");
  while (position !== -1) {
    starts.push(position + 1);
    position = original.indexOf("\n", position + 1);
  }
  return starts;
}

function lineAt(starts: number[], offset: number): number {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle]! <= offset) low = middle;
    else high = middle;
  }
  return low + 1;
}

function querySpans(original: string, starts: number[], query: string): SourceSpan[] {
  const ranges: Array<{ first: number; last: number }> = [];
  for (let index = 0; index < starts.length; index++) {
    const line = original.slice(starts[index], starts[index + 1] ?? original.length);
    if (!line.toLowerCase().includes(query)) continue;
    const first = Math.max(0, index - 2);
    const last = Math.min(starts.length - 1, index + 2);
    const previous = ranges.at(-1);
    if (previous && first <= previous.last + 1) previous.last = Math.max(previous.last, last);
    else ranges.push({ first, last });
  }
  return ranges.map(range => ({ start: starts[range.first]!, end: starts[range.last + 1] ?? original.length }));
}

/**
 * Page immutable context without deleting its middle. Offsets use JavaScript
 * UTF-16 code units and refer to the chosen selection, not always the original.
 * Query results retain matching lines plus two surrounding lines. Gaps are
 * explicitly labeled; sourceRanges maps returned evidence to original offsets.
 */
export function createRetrievalPage(original: string, options: RetrievalPageOptions = {}): RetrievalPage {
  const maximum = integer(options.maxCharacters, DEFAULT_PAGE, 256, MAX_PAGE);
  const starts = lineOffsets(original);
  const query = typeof options.query === "string" ? options.query.trim().slice(0, 500) : "";
  const selection: RetrievalPage["selection"] = query ? "query"
    : options.startLine !== undefined || options.endLine !== undefined ? "lines" : "original";
  let sources: SourceSpan[];
  if (query) {
    sources = querySpans(original, starts, query.toLowerCase());
  } else if (selection === "lines") {
    const first = integer(options.startLine, 1, 1, Number.MAX_SAFE_INTEGER);
    const last = integer(options.endLine, starts.length, first, Number.MAX_SAFE_INTEGER);
    sources = first > starts.length ? [] : [{ start: starts[first - 1]!, end: starts[Math.min(last, starts.length)] ?? original.length }];
  } else {
    sources = [{ start: 0, end: original.length }];
  }

  // Keep span offsets instead of concatenating the full selected payload.
  const selected: SelectedSpan[] = [];
  let totalChars = 0;
  for (const [index, span] of sources.entries()) {
    if (index) {
      selected.push({ start: 0, end: 0, selectedStart: totalChars, selectedEnd: totalChars + QUERY_GAP.length, separator: QUERY_GAP });
      totalChars += QUERY_GAP.length;
    }
    selected.push({ ...span, selectedStart: totalChars, selectedEnd: totalChars + span.end - span.start });
    totalChars += span.end - span.start;
  }
  const offset = integer(options.offset, 0, 0, totalChars);
  let end = Math.min(totalChars, offset + maximum);
  const charAt = (position: number): number | undefined => {
    const span = selected.find(item => position >= item.selectedStart && position < item.selectedEnd);
    if (!span) return undefined;
    const relative = position - span.selectedStart;
    return span.separator !== undefined ? span.separator.charCodeAt(relative) : original.charCodeAt(span.start + relative);
  };
  // Generated continuation offsets never split a Unicode surrogate pair.
  const previous = charAt(end - 1);
  const next = charAt(end);
  if (end < totalChars && end > offset && previous !== undefined && next !== undefined &&
      previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;

  const chunks: string[] = [];
  const sourceRanges: RetrievalSourceRange[] = [];
  let sourceRangesTruncated = false;
  for (const span of selected) {
    const from = Math.max(offset, span.selectedStart);
    const to = Math.min(end, span.selectedEnd);
    if (to <= from) continue;
    const relativeStart = from - span.selectedStart;
    const relativeEnd = to - span.selectedStart;
    if (span.separator !== undefined) {
      chunks.push(span.separator.slice(relativeStart, relativeEnd));
    } else {
      const sourceStart = span.start + relativeStart;
      const sourceEnd = span.start + relativeEnd;
      chunks.push(original.slice(sourceStart, sourceEnd));
      if (sourceRanges.length < MAX_SOURCE_RANGES) {
        sourceRanges.push({ pageStart: from - offset, pageEnd: to - offset, sourceStart, sourceEnd, startLine: lineAt(starts, sourceStart), endLine: lineAt(starts, sourceEnd - 1) });
      } else sourceRangesTruncated = true;
    }
  }
  const hasMore = end < totalChars;
  const nextOffset = hasMore ? end : null;
  const notice = [
    `Selection: ${selection}. Character offsets [${offset}, ${end}) of ${totalChars} selected UTF-16 characters (${original.length} in the original).`,
    totalChars === 0 ? "No content matched this selection." : "Page content is contiguous; no middle characters were removed.",
    selection === "query" ? "Query selection contains matching lines with two surrounding lines; labeled gaps are not original content. Omit query and line filters to retrieve the full original." :
      selection === "lines" ? "This selection covers only the requested source lines. Omit line filters to retrieve the full original." : "",
    hasMore ? `More selected content remains. Call retrieve_context again with the same ticket, query and line filters, and offset ${nextOffset}.` : "End of this selection; nextOffset is null."
  ].filter(Boolean).join(" ");
  return { content: chunks.join(""), offset, nextOffset, totalChars, originalChars: original.length, hasMore, selection, sourceRanges, sourceRangesTruncated, notice };
}
