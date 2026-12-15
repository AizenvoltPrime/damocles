import { PANELS, type Panel } from './limits';
import { isTokenName, isValidTokenValue, type LookKind, type ThemePalette } from './tokens';

/** A palette's declarations; throws on a token name or value outside its strict format, since these reach CSS text. */
function declarations(palette: ThemePalette): string {
  return Object.entries(palette).map(([name, value]) => {
    if (!isTokenName(name) || !isValidTokenValue(name, value)) throw new Error(`${name}: ${JSON.stringify(value)} is not a valid token value`);
    return `${name}: ${value};`;
  }).join(' ');
}

/** The rule a palette paints. */
export function paletteCss(palette: ThemePalette, kind: LookKind, selector: ':root' | '[data-trusted]' = ':root'): string {
  return `${selector} { color-scheme: ${kind === 'dark' ? 'dark' : 'light'}; ${declarations(palette)} }`;
}

/** One rule per panel that sets tokens of its own, on its marker, in PANELS order; empty without any. */
export function panelTokensCss(tokens: Readonly<Partial<Record<Panel, ThemePalette>>>): string {
  return PANELS.flatMap((panel) => {
    const palette = tokens[panel];
    return palette && Object.keys(palette).length > 0 ? [`[data-wallpaper-panel="${panel}"] { ${declarations(palette)} }`] : [];
  }).join('\n');
}
