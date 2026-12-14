// Ported from lib/daemon/question-form.ts (`hasQuestionForm`): the board is
// its own package and does not import rt's daemon tree. Keep the two in step;
// apps/board/src/__tests__/question-form.test.ts runs both on the same screens.

/** Claude Code's AskUserQuestion footer before 2.1.339. The navigate hint
    varies with the question count ("↑/↓" for one, "Tab/Arrow keys" for
    several), vim mode prefixes "-- INSERT -- · " and drops "Esc to cancel",
    and a narrow pane wraps the rest onto the next row, so the start of the
    footer is what is matched. The folder-trust and relocation dialogs say
    "Enter to confirm", never "Enter to select", so they never match. */
const FORM_FOOTER_START_RE =
  /^(?:-- [A-Z][A-Z ]* -- · )?Enter to select(?: · |\s*$)/;

/** The footer from 2.1.339 on (lower case from 2.1.341): indented two
    spaces, hints in a new order, and the ones that do not fit left out. The
    editor hint counts only after another one: a plan prompt opens with it. */
const INDENTED_FOOTER_RE =
  /^ {2}(?:-- [A-Z][A-Z ]* -- · )?(?:(?:[^\s·]+ to [^·]+ · )*(?:enter to (?:select|submit)|space to toggle)|(?:[^\s·]+ to [^·]+ · )+\S+ to edit in)(?:\s|$)/i;

/** Rows under the form a pane whose input is not docked to the bottom can
    leave (status line, mode line, agents panel). */
const BOTTOM_REGION_ROWS = 30;

/** Rows that end the search: a transcript entry ("⏺") or a prompt input ("❯")
    at column 0 means no form is up, and a cursor on a numbered option below
    the footer means another dialog is. */
const STOPPER_RE = /^(?:[⏺❯]|\s+❯ \d+\. )/;

/** True when the bottom of the pane's visible screen holds an
    AskUserQuestion form footer with no stopper row after it. */
export function hasQuestionForm(screen: string): boolean {
  const rows = screen.split('\n').filter(row => row.trim() !== '');
  const region = rows.slice(-BOTTOM_REGION_ROWS);
  for (let i = region.length - 1; i >= 0; i--) {
    const row = region[i]!;
    if (STOPPER_RE.test(row)) return false;
    if (FORM_FOOTER_START_RE.test(row) || INDENTED_FOOTER_RE.test(row))
      return true;
  }
  return false;
}
