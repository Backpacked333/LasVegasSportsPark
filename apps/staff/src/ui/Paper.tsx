/**
 * Printing from a screen (`paper.css`). `PaperOnly` holds a sheet that exists on paper only: it is
 * in the page while `printPaper` runs and not before or after, and the printout is that sheet and
 * not the page it was opened from. A screen whose content is already the sheet simply calls
 * `window.print()`: the stylesheet leaves the shell and the controls out.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';

const PAPER_EVENT = 'staff:print-paper';

export function PaperOnly({ children }: { children: ReactNode }) {
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    // The print dialog takes what is in the page at that moment, so the sheet is written at once.
    const show = () => flushSync(() => setPrinting(true));
    const clear = () => setPrinting(false);
    window.addEventListener(PAPER_EVENT, show);
    window.addEventListener('afterprint', clear);
    return () => {
      window.removeEventListener(PAPER_EVENT, show);
      window.removeEventListener('afterprint', clear);
    };
  }, []);
  return printing
    ? createPortal(<div className="paper-only">{children}</div>, document.body)
    : null;
}

export function printPaper(): void {
  const page = document.documentElement;
  page.dataset.print = 'paper';
  window.dispatchEvent(new Event(PAPER_EVENT));
  window.addEventListener('afterprint', () => delete page.dataset.print, { once: true });
  window.print();
}
