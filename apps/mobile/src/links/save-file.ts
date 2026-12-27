/** Saving a file the app made: only a browser can (`save-file.web.ts`). */
export function saveTextFile(_file: { name: string; type: string; text: string }): void {
  // A phone has no way to without a file module; the button for it is not shown there.
}
