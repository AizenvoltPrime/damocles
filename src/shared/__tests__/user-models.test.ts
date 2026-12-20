import { describe, expect, it } from 'vitest';
import { isLoopbackEndpoint } from '../user-models';

describe('isLoopbackEndpoint', () => {
  it('recognises loopback hosts only', () => {
    for (const url of ['http://127.0.0.1:8080/v1', 'http://localhost:1234', 'http://[::1]:9/v1', 'https://api.localhost/x']) expect(isLoopbackEndpoint(url), url).toBe(true);
    for (const url of ['http://0.0.0.0:11434', 'http://localhost.:1234', 'http://api.localhost./x', 'http://[::ffff:127.0.0.1]:8080', 'http://[::ffff:7f00:1]/v1', 'http://[::]:9', 'http://[::ffff:0.0.0.0]:8080', 'http://127.1:8080', 'http://0x7f000001/v1', 'http://[0:0:0:0:0:0:0:1]/v1']) expect(isLoopbackEndpoint(url), url).toBe(true);
    for (const url of ['https://api.anthropic.com', 'http://10.0.0.5:8080', 'http://128.0.0.1', 'http://[::ffff:a00:5]/v1', 'http://localhost.example.com', 'not a url']) expect(isLoopbackEndpoint(url), url).toBe(false);
  });
});
