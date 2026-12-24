/**
 * Printing from a screen (`paper.css`). `PaperOnly` holds a sheet that exists on paper only; while
 * `printPaper` runs, the printout is that sheet and not the page it was opened from. A screen whose
 * content is already the sheet simply calls `window.print()`: the stylesheet leaves the shell and
 * the controls out.
 */
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

export function PaperOnly({ children }: { children: ReactNode }) {
  return createPortal(<div className="paper-only">{children}</div>, document.body);
}

export function printPaper(): void {
  const page = document.documentElement;
  page.dataset.print = 'paper';
  window.addEventListener('afterprint', () => delete page.dataset.print, { once: true });
  window.print();
}
