import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { CodexCliBackend } from '../container/agent-runner/src/codex-cli-backend.js';
import { isReceiptForSentMessage } from './reply-policy.js';

describe('isReceiptForSentMessage', () => {
  it('drops the closing text when a service event was already answered', () => {
    expect(
      isReceiptForSentMessage({
        messageSent: true,
        messageCount: 1,
        agentEventCount: 1,
      }),
    ).toBe(true);
  });

  it('keeps the closing text when it is the only message', () => {
    for (const messageSent of [false, undefined])
      expect(
        isReceiptForSentMessage({
          messageSent,
          messageCount: 1,
          agentEventCount: 1,
        }),
      ).toBe(false);
  });

  it('keeps the answer to anything the user wrote', () => {
    expect(
      isReceiptForSentMessage({
        messageSent: true,
        messageCount: 1,
        agentEventCount: 0,
      }),
    ).toBe(false);
    expect(
      isReceiptForSentMessage({
        messageSent: true,
        messageCount: 2,
        agentEventCount: 1,
      }),
    ).toBe(false);
  });
});

describe('Codex run without a closing message', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true });
  });

  function codexThat(script: string): CodexCliBackend {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stub-'));
    dirs.push(dir);
    const bin = path.join(dir, 'codex');
    fs.writeFileSync(bin, `#!/bin/sh\ncat >/dev/null\n${script}\n`, {
      mode: 0o755,
    });
    return new CodexCliBackend(bin);
  }
  const options = { cwd: os.tmpdir(), env: { PATH: process.env.PATH } };

  it('returns no output instead of the raw event stream', async () => {
    const result = await codexThat(
      `echo '{"type":"turn.started"}'; echo '{"type":"turn.completed"}'`,
    ).invoke('hi', options);
    expect(result).toMatchObject({ exitCode: 0, output: null });
  });

  it('still describes a failure', async () => {
    const result = await codexThat('echo quota >&2; exit 1').invoke(
      'hi',
      options,
    );
    expect(result).toMatchObject({ exitCode: 1, output: 'quota' });
  });
});
