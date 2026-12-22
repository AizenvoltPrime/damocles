// KeyboardEvent.key of the keys that only modify another, which Electron's Input.key names alike.
const MODIFIER_KEYS: ReadonlySet<string> = new Set(['Alt', 'AltGraph', 'CapsLock', 'Control', 'Fn', 'FnLock', 'Meta', 'NumLock', 'ScrollLock', 'Shift', 'Symbol', 'SymbolLock']);

export function isModifierKey(key: string): boolean {
  return MODIFIER_KEYS.has(key);
}
