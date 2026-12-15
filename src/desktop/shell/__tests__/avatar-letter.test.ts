import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AVATAR_TINT } from '@shared/themes/avatar';

// A project's letter and its tint come from the palette's avatar tokens (D12), which avatar.test.ts holds at AA at every hue; the
// tint keeps its reference lightness and alpha, which only this stylesheet draws.
const css = fs.readFileSync(path.resolve(__dirname, '../style.css'), 'utf8');

function block(selector: string): string {
  const found = new RegExp(`(?:^|\\}|\\*/)\\s*${selector.replace(/[.()]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'm').exec(css);
  if (!found) throw new Error(`no "${selector}" rule`);
  return found[1]!;
}

const tint = (alpha: number): string => `background-color: oklch(${AVATAR_TINT.l} var(--d-avatar-c) var(--avatar-hue) / ${alpha});`;

describe('the project avatar letter', () => {
  it('reads the avatar tokens for its letter and its tint\'s chroma', () => {
    const rule = block('.project-avatar');
    expect(rule).toContain('color: oklch(var(--d-avatar-l) var(--d-avatar-c) var(--avatar-hue));');
    expect(rule).toContain(tint(AVATAR_TINT.alpha.dark));
  });

  it('takes the light tint\'s alpha in a light look, and the same letter tokens', () => {
    const rule = block('.vscode-light .project-avatar');
    expect(rule).toContain(tint(AVATAR_TINT.alpha.light));
    expect(rule).not.toMatch(/(?:^|[;\s])color:/);
  });

  it('names no other letter or tint color', () => {
    const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
      selector: match[1]!.trim(),
      declarations: match[2]!.split(';').map((declaration) => declaration.trim()).filter(Boolean),
    }));
    const avatarColors = rules
      .filter((rule) => rule.selector.includes('.project-avatar'))
      .flatMap((rule) => rule.declarations.filter((declaration) => /^(?:color|background(?:-color)?)\s*:/.test(declaration)).map((declaration) => `${rule.selector} { ${declaration} }`));
    expect(avatarColors.length).toBeGreaterThanOrEqual(3);
    expect(avatarColors.filter((declaration) => !declaration.includes('var(--d-avatar-'))).toEqual([]);
    // Only the selection mark keeps literal values (avatar-mark-contrast.test.ts).
    const hued = rules.flatMap((rule) => rule.declarations.filter((declaration) => declaration.includes('var(--avatar-hue)')).map((declaration) => `${rule.selector} { ${declaration} }`));
    expect(hued.filter((declaration) => !/\{ --avatar-mark:/.test(declaration) && !declaration.includes('var(--d-avatar-'))).toEqual([]);
  });
});
