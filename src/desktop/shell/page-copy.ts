/**
 * Puts text on the clipboard with the page's own copy, whose event this text goes into: it needs no clipboard permission, only
 * the activation of the click it runs in. False when the page copied nothing.
 */
export function copyText(text: string): boolean {
  const write = (event: ClipboardEvent): void => {
    event.preventDefault();
    event.stopImmediatePropagation();
    event.clipboardData?.setData('text/plain', text);
  };
  document.addEventListener('copy', write, true);
  try {
    return document.execCommand('copy');
  } finally {
    document.removeEventListener('copy', write, true);
  }
}
