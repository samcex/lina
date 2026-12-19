import { expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityAdapter, parseAntigravityModels } from '../../src/server/agents/antigravity.js';
import { usageResetHint } from '../../src/server/agents/limit-reset.js';
import type { AgentStreamEvent } from '../../src/server/agents/types.js';

async function run(lines: unknown[], fullAccess = true, exit = 0) {
  const cwd = mkdtempSync(join(tmpdir(), 'lina-agy-test-'));
  try {
    const bin = join(cwd, 'agy');
    writeFileSync(bin, `#!/usr/bin/env node
const fs=require('node:fs');
fs.writeFileSync('request.json', JSON.stringify({args: process.argv.slice(2), stdin: JSON.parse(fs.readFileSync(0,'utf8'))}));
for (const record of ${JSON.stringify(lines)}) console.log(JSON.stringify(record));
process.exitCode=${exit};`, { mode: 0o700 });
    const events: AgentStreamEvent[] = [];
    const result = await new AntigravityAdapter(bin).runTurn({
      model: 'gemini-test', effort: 'medium', resumeId: 'saved-session', cwd,
      systemPrompt: 'Role instructions', prompt: 'Private task\nSecond line', fullAccess,
      signal: new AbortController().signal, access: fullAccess ? 'write' : 'read', network: fullAccess,
      turnTimeoutMs: 10000, idleTimeoutMs: 5000,
    }, e => events.push(e));
    return { result, events, ...JSON.parse(readFileSync(join(cwd, 'request.json'), 'utf8')) as { args: string[]; stdin: any } };
  } finally { rmSync(cwd, { force: true, recursive: true }); }
}

it('sends prompts on stdin, resumes the correct conversation, streams activity and counts usage once', async () => {
  const step = (data: object) => ({ event: 'step_update', step_update: data });
  const tool = { step_type: 'tool', step_index: 1, tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'git status' } } };
  const { args, stdin, events, result } = await run([
    { event: 'init', conversation_id: 'saved-session', init: { model: 'gemini-test' } },
    step({ ...tool, state: 'ACTIVE' }),
    step({ ...tool, state: 'DONE', tool_info: { ...tool.tool_info, output: 'token=abcd1234' } }),
    step({ step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'Finished' }),
    { event: 'result', result: { status: 'SUCCESS', response: 'Finished', usage: { input_tokens: 16, cache_read_tokens: 5, output_tokens: 7 } } },
  ]);
  expect(args.join(' ')).toContain('--conversation saved-session');
  expect(args).toContain('--dangerously-skip-permissions');
  expect(args.join(' ')).not.toContain('Private task');
  expect(stdin).toEqual({ event: 'user', message: { content: 'Role instructions\n\nPrivate task\nSecond line' } });
  expect(events.filter(e => e.t === 'tool')).toMatchObject([{ id: 'agy-1', state: 'running' }, { id: 'agy-1', state: 'ok' }]);
  expect(JSON.stringify(events)).not.toContain('abcd1234');
  expect(events.filter(e => e.t === 'usage')).toHaveLength(1);
  expect(result).toMatchObject({ ok: true, text: 'Finished', providerSessionId: 'saved-session', usage: { inputTokens: 16, outputTokens: 7, cachedInputTokens: 5 } });
});

it('reports real compact reset durations and keeps restricted review turns restricted', async () => {
  const error = 'Individual quota reached. Resets in 25h47m49s.';
  const { args, result } = await run([{ event: 'result', result: { status: 'ERROR', error } }], false, 3);
  expect(args).toContain('--sandbox');
  expect(args).not.toContain('--dangerously-skip-permissions');
  expect(args.join(' ')).toContain('write_file(*)');
  expect(result.error?.code).toBe('rate_limited');
  expect(usageResetHint(error, 0)).toBe(92869000);
  expect(result.error?.retryAt).toBeGreaterThan(Date.now() + 25 * 3600000);
});

it('does not count a truncated stream as completed and only offers Gemini models', async () => {
  expect((await run([{ event: 'init', conversation_id: 'x' }])).result.ok).toBe(false);
  expect(parseAntigravityModels('Fetching models...\ngemini-neon\tNeon\nclaude-test\tClaude\n').map(m => m.id)).toEqual(['gemini-neon']);
});
