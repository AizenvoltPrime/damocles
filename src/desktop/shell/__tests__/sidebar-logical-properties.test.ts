import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

// These files use logical properties, so they mirror in a right-to-left page without rules of their own. A physical utility or
// a fixed popup side here stays put when the page mirrors. The sidebar's frame (SidebarFrame.vue and Sidebar.vue's width sash)
// is not covered.

const SHELL = path.resolve(__dirname, '..');
const SIDEBAR = [
  'ProjectRail.vue', 'RailAvatar.vue', 'RailCap.vue', 'ProjectHeader.vue', 'SidebarNotices.vue', 'FolderCard.vue', 'ChatGroupLabel.vue', 'ChatRow.vue',
  'TagDot.vue', 'WorktreeGroupRow.vue', 'StarredTabs.vue', 'StarredTab.vue', 'StarredGroupChip.vue', 'TabContour.vue', 'ToolsDock.vue', 'ToolTabFace.vue', 'ToolPane.vue', 'FilesBranchChip.vue', 'sidebar-section.ts',
].map((file) => `components/${file}`);
const VIEWERS_AND_EXPORT = [
  'editor/MediaViewerTab.vue', 'editor/OfflinePlaceholder.vue', 'editor/PdfViewerTab.vue', 'editor/PdfToolbar.vue', 'editor/PdfFindBar.vue', 'editor/PdfPasswordCard.vue',
  'overlay/components/QuitPdfsDialog.vue', 'overlay/components/DesignExportDialog.vue',
];
const FILES = [...SIDEBAR, ...VIEWERS_AND_EXPORT];

// A Tailwind utility on a physical side, after any variants and an optional minus.
const PHYSICAL = /^(?:[^:\s]+:)*-?(?:(?:left|right|[pm][lr]|scroll-[pm][lr])-\S+|(?:border-[lr]|rounded-[lr]|rounded-[tb][lr])(?:-\S+)?|text-(?:left|right)|(?:float|clear)-(?:left|right))$/;
// A gradient or mask arbitrary value aimed at a physical side, which only an rtl: twin mirrors.
const AIMED = /(?:to|at)_(?:left|right)(?![a-z])/;

/** The file's words, comments dropped, split where a class list or a string ends. */
function words(file: string): string[] {
  const text = fs.readFileSync(path.join(SHELL, file), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  return text.split(/[\s"'`]+/).filter((word) => word !== '');
}

const mirrored = (word: string): string => `rtl:${word.replace(/_(left|right)(?![a-z])/g, (_side, side: string) => (side === 'left' ? '_right' : '_left'))}`;

describe('the sidebar rail and work column, the file viewers and the design export dialog', () => {
  it.each(FILES)('%s uses logical utilities only', (file) => {
    expect(words(file).filter((word) => PHYSICAL.test(word))).toEqual([]);
  });

  it.each(FILES)('%s mirrors each gradient aimed at a side with an rtl: twin', (file) => {
    const all = words(file);
    const aimed = all.filter((word) => AIMED.test(word) && !word.startsWith('rtl:'));
    expect(aimed.filter((word) => !all.includes(mirrored(word)))).toEqual([]);
  });

  it.each(FILES)('%s opens no popup on a fixed side', (file) => {
    expect(fs.readFileSync(path.join(SHELL, file), 'utf8')).not.toMatch(/\bside="(?:left|right)"/);
  });

  it('catches the physical forms it forbids, and passes their logical twins', () => {
    for (const word of ['pl-2', 'pr-1.5', 'ml-0.5', '-right-0.75', 'left-4', 'border-l', 'rounded-bl-5', 'text-left', 'hover:mr-1', '@max-[17rem]/sb:pl-0']) expect(PHYSICAL.test(word), word).toBe(true);
    for (const word of ['ps-2', 'pe-1.5', 'ms-0.5', '-inset-e-0.75', 'inset-s-4', 'border-s', 'rounded-es-5', 'text-start', 'rounded-lg', 'border-lime-500', 'place-items-center', 'px-2', 'mx-0.5']) expect(PHYSICAL.test(word), word).toBe(false);
    expect(mirrored('mask-[linear-gradient(to_left,black)]')).toBe('rtl:mask-[linear-gradient(to_right,black)]');
    expect(AIMED.test('mask-[radial-gradient(circle_at_right_--spacing(0.125)_bottom,black)]')).toBe(true);
  });
});
