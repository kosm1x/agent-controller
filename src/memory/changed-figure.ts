/**
 * Tells a corrected fact from a repeated one. Two sentences that differ only
 * in a number are near-identical to an embedding, so upsertFact asks here
 * whether a figure was swapped before it treats the incoming text as a repeat.
 */

/** Digits, continued through . , : / or - when a digit follows; optional %. */
const FIGURE_RE = /\d+(?:[.,:/-]\d+)*%?/g;

function figures(text: string): Set<string> {
  return new Set((text.match(FIGURE_RE) ?? []).map((f) => f.replaceAll(",", "")));
}

/**
 * True when each text holds a figure the other lacks. A figure that was only
 * added or only dropped is not a change. Accepted limits, still a repeat: two
 * figures that trade places, a figure that becomes a second copy of another
 * one already present, and a changed sign.
 */
export function hasChangedFigure(storedText: string, incomingText: string): boolean {
  const stored = figures(storedText);
  const incoming = figures(incomingText);
  return (
    [...stored].some((f) => !incoming.has(f)) &&
    [...incoming].some((f) => !stored.has(f))
  );
}
