/** Whether a key is `letter` ('a' to 'z'): by its letter on a Latin layout (AZERTY's included), else by its place, since a Greek layout's A key reads α. */
export function isLetterKey(event: KeyboardEvent, letter: string): boolean {
  return /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() === letter : event.code === `Key${letter.toUpperCase()}`;
}
