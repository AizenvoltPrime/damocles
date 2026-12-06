// Main's parse of an artifact check's run (docs/artifacts.md "End-of-turn check"): the console lines are the page's text and
// the scan's answer crosses the design renderer process, so both are hostile; the answer holds exactly the wire's bounds.
import { log } from '../../../core/logger';
import {
  AXE_RULE_ID,
  KEPT_AXE_IMPACTS,
  MAX_AXE_HELP_CHARS,
  MAX_AXE_SELECTOR_CHARS,
  MAX_AXE_SELECTORS,
  MAX_AXE_VIOLATIONS,
  MAX_CONSOLE_ERRORS,
  type ArtifactCheckResult,
  type ArtifactViolation,
} from '../../../shared/artifact-check';
import type { ArtifactCheckRun } from '../design/design-runner';
import { consoleLine, shownPageText } from './artifact-console';

/** The first MAX_CONSOLE_ERRORS strings, each through visibleText and cut to MAX_CONSOLE_LINE_CHARS; anything else is dropped. */
export function parseConsoleLines(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const lines: string[] = [];
  for (const line of raw as unknown[]) {
    if (lines.length >= MAX_CONSOLE_ERRORS) break;
    if (typeof line === 'string') lines.push(consoleLine(line));
  }
  return lines;
}

const isKeptImpact = (value: unknown): value is ArtifactViolation['impact'] => (KEPT_AXE_IMPACTS as readonly unknown[]).includes(value);

/**
 * The scan's violations, at most MAX_AXE_VIOLATIONS: one whose rule id fails AXE_RULE_ID, whose impact is not serious or
 * critical, or whose help or selectors are malformed is dropped; help and each of at most MAX_AXE_SELECTORS selectors go
 * through visibleText and are cut, never refused. Undefined when the answer is not a list.
 */
export function parseAxeViolations(raw: unknown): ArtifactViolation[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const violations: ArtifactViolation[] = [];
  for (const item of raw as unknown[]) {
    if (violations.length >= MAX_AXE_VIOLATIONS) break;
    if (typeof item !== 'object' || item === null) continue;
    const { id, impact, help, selectors } = item as Record<string, unknown>;
    if (typeof id !== 'string' || !AXE_RULE_ID.test(id) || !isKeptImpact(impact) || typeof help !== 'string' || !Array.isArray(selectors)) continue;
    const shown = (selectors as unknown[]).filter((selector): selector is string => typeof selector === 'string').slice(0, MAX_AXE_SELECTORS);
    violations.push({ id, impact, help: shownPageText(help, MAX_AXE_HELP_CHARS), selectors: shown.map((selector) => shownPageText(selector, MAX_AXE_SELECTOR_CHARS)) });
  }
  return violations;
}

/** `artifacts.check`'s answer from the run: its lines and violations parsed (none when the scan failed or answered malformed), and its frame as the thumbnail when one fits. */
export function artifactCheckResult(run: ArtifactCheckRun, thumbnail: (png: Uint8Array) => Uint8Array | undefined): ArtifactCheckResult {
  const errors = parseConsoleLines(run.lines);
  if (run.timedOut) return { errors, violations: [], timedOut: true };
  const jpeg = run.frame === undefined ? undefined : thumbnail(run.frame);
  const violations = 'violations' in run ? parseAxeViolations(run.violations) : [];
  if (violations === undefined) log('[artifacts] the accessibility scan answered a malformed result; the check keeps no violations');
  return { errors, violations: violations ?? [], ...(jpeg !== undefined ? { thumbnail: jpeg } : {}) };
}
