import * as http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactServer, type ArtifactServerDeps } from '../artifacts/artifact-server';

const PAGE = new TextEncoder().encode('<html><body>Release dashboard</body></html>');
const target = { authority: 'ssh+h1', artifactId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.release-dashboard' };

function get(url: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    http.get(url, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

let server: ArtifactServer | undefined;
afterEach(async () => {
  await server?.dispose();
  server = undefined;
});

function serve(page: ArtifactServerDeps['page']): { opened: string[]; server: ArtifactServer } {
  const opened: string[] = [];
  server = new ArtifactServer({ page, openExternal: async (url) => { opened.push(url); return true; } });
  return { opened, server };
}

describe('the artifact Open in browser server', () => {
  it('opens the loopback URL of the standalone page, built again at each request, with scripts on and the network off', async () => {
    const page = vi.fn<ArtifactServerDeps['page']>(async () => PAGE);
    const { opened, server } = serve(page);
    expect(await server.open(target)).toBe(true);
    expect(opened).toEqual([expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/d\/[A-Za-z0-9_-]{43}\/index\.html$/)]);
    const first = await get(opened[0]!);
    expect(first.status).toBe(200);
    expect(first.body).toBe('<html><body>Release dashboard</body></html>');
    // the inlined assets load as data: under the header policy too, and each page opened has an opaque origin
    const csp = String(first.headers['content-security-policy']);
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toMatch(/script-src [^;]*data:/);
    expect(csp).toMatch(/style-src [^;]*data:/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toMatch(/sandbox allow-scripts allow-downloads allow-modals$/);
    expect(csp).not.toContain('allow-same-origin');
    await get(opened[0]!);
    expect(page).toHaveBeenCalledTimes(2);
    expect(page).toHaveBeenCalledWith(target);
  });

  it('serves no other path and answers 404 while no chat of the window can build the page', async () => {
    let held = true;
    const { opened, server } = serve(async () => (held ? PAGE : undefined));
    await server.open(target);
    const base = opened[0]!.replace(/index\.html$/, '');
    expect((await get(`${base}assets/app.js`)).status).toBe(404);
    held = false;
    expect((await get(opened[0]!)).status).toBe(404);
  });

  it('keeps one token per authority and artifact until it is revoked, then the URL is gone and the idle server closes', async () => {
    const { opened, server } = serve(async () => PAGE);
    await server.open(target);
    await server.open(target);
    await server.open({ ...target, authority: 'local' });
    const tokens = opened.map((url) => /\/d\/([^/]+)\//.exec(url)![1]);
    expect(tokens[1]).toBe(tokens[0]);
    expect(tokens[2]).not.toBe(tokens[0]);
    server.revoke(target);
    expect((await get(opened[0]!)).status).toBe(404);
    expect((await get(opened[2]!)).status).toBe(200);
    server.revoke({ ...target, authority: 'local' });
    expect(server.boundPort()).toBeUndefined();
    await expect(get(opened[2]!)).rejects.toThrow();
  });
});
