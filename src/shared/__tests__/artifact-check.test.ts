import { describe, expect, it } from 'vitest';
import { parseArtifactScreenshotDetails, parseOpenArtifactDetails } from '../artifact-check';
import { MAX_ARTIFACT_TITLE_CHARS } from '../types/artifacts';

const ARTIFACT = '0190a0b1-0000-7000-8000-000000000901.dashboard';
const WIDTH = { width: 1280, cssHeight: 800, contentHeight: 2400 };

describe('an artifact tool result\'s details', () => {
  it('rebuilds ArtifactScreenshot details from their known fields, the title made visible within its bound', () => {
    const details = parseArtifactScreenshotDetails({ artifactId: ARTIFACT, title: `Board\u202e${'x'.repeat(300)}`, version: 3, widths: [{ ...WIDTH, extra: 1 }], extra: 'x' });
    expect(details).toEqual({ artifactId: ARTIFACT, title: expect.stringMatching(/^Board\\u\{202E\}x+$/), version: 3, widths: [WIDTH] });
    expect(details!.title.length).toBeLessThanOrEqual(MAX_ARTIFACT_TITLE_CHARS);
    expect(parseArtifactScreenshotDetails({ artifactId: ARTIFACT, title: 'Board', widths: [WIDTH] })).toEqual({ artifactId: ARTIFACT, title: 'Board', widths: [WIDTH] });
  });

  it('refuses ArtifactScreenshot details that name no artifact or hold a bad width', () => {
    expect(parseArtifactScreenshotDetails({ artifactId: 'no-artifact', title: 'Board', widths: [WIDTH] })).toBeUndefined();
    expect(parseArtifactScreenshotDetails({ artifactId: ARTIFACT, title: 'Board', widths: [{ ...WIDTH, width: -1 }] })).toBeUndefined();
    expect(parseArtifactScreenshotDetails({ artifactId: ARTIFACT, title: 'Board', widths: Array.from({ length: 5 }, () => WIDTH) })).toBeUndefined();
    expect(parseArtifactScreenshotDetails({ artifactId: ARTIFACT, title: 'Board', version: 1.5, widths: [WIDTH] })).toBeUndefined();
  });

  it('rebuilds OpenArtifact details from their known fields, and refuses ones that name no artifact', () => {
    expect(parseOpenArtifactDetails({ artifactId: ARTIFACT, title: 'Line\none', extra: 1 })).toEqual({ artifactId: ARTIFACT, title: 'Line\\u{A}one' });
    expect(parseOpenArtifactDetails({ artifactId: ARTIFACT, title: 'y'.repeat(500) })!.title).toHaveLength(MAX_ARTIFACT_TITLE_CHARS);
    expect(parseOpenArtifactDetails({ artifactId: '../x', title: 'Board' })).toBeUndefined();
  });
});
