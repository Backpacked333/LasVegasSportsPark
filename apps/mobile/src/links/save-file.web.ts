/**
 * Saves a file the app made to the browser's downloads. A `data:` address does not work for this:
 * browsers refuse to open one from a page. Metro picks this file on the web only.
 */
export function saveTextFile({ name, type, text }: { name: string; type: string; text: string }) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  // The browser has read it by then.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
