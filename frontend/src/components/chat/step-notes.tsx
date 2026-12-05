/**
 * Where a turn's step narration ends and its answer begins.
 *
 * A step-driven workflow makes the model talk at every step, and each of those
 * talks summarises everything so far — so the same conclusion arrives five
 * times and the real answer is buried in the middle of it. The backend records
 * where each step's narration ends; the text after the last boundary is the
 * answer. The narration itself is shown inside the folded execution block (see
 * ``Trace``), so this module only decides where the copy button's text starts.
 */

import type { AnswerSection } from "@/lib/api";

interface AnswerNote {
  step: string;
  text: string;
}

/**
 * Split a turn's text into the step narrations and the answer.
 *
 * Boundaries with nothing behind them are dropped: a workflow that announces a
 * step *after* the closing sentence would otherwise leave an empty answer and
 * hide the only text the user came for.
 */
export function splitSections(
  content: string,
  sections: AnswerSection[] | undefined,
): { notes: AnswerNote[]; answer: string } {
  const cuts = (sections ?? []).filter(
    (section) => section.end > 0 && section.end <= content.length,
  );
  while (cuts.length > 0 && !content.slice(cuts[cuts.length - 1].end).trim()) {
    cuts.pop();
  }
  if (cuts.length === 0) return { notes: [], answer: content };

  const notes: AnswerNote[] = [];
  let start = 0;
  for (const cut of cuts) {
    const text = content.slice(start, cut.end).trim();
    if (text) notes.push({ step: cut.step, text });
    start = cut.end;
  }
  return { notes, answer: content.slice(start).replace(/^\n+/, "") };
}
