// The hue each stored tag or host color name paints; the names stay in settings and remote-hosts.json, so they never change.
// Each value is a Hue of src/shared/themes/tokens.ts, and a host tone's also a SafetyHue.
export const TONE_HUES: {
  readonly accent: 'blue';
  readonly success: 'green';
  readonly warning: 'amber';
  readonly danger: 'red';
  readonly info: 'indigo';
  readonly design: 'purple';
  readonly muted: 'gray';
} = {
  accent: 'blue',
  success: 'green',
  warning: 'amber',
  danger: 'red',
  info: 'indigo',
  design: 'purple',
  muted: 'gray',
};
