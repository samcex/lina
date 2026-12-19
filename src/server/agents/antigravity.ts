// Antigravity CLI headless protocol. A single NDJSON input yields exactly one result.
// https://antigravity.google/docs/cli/headless/
import { tmpdir } from 'node:os';
import { ANTIGRAVITY_MODEL, type ActivityKind, type AgentModels, type ModelInfo, type UsageTotals } from '../../shared/types.js';
import { classifyCommand, displayPath, oneLine } from './classify.js';
import { classifyError } from './errors.js';
import { agentEnv, execText, runProcess, which } from './proc.js';
import { redact } from './redact.js';
import type { AgentAdapter, AgentStreamEvent, TurnOptions, TurnResult } from './types.js';

export const antigravityBin = () => process.env.LINA_ANTIGRAVITY_BIN || 'agy';

export function parseAntigravityModels(output: string): ModelInfo[] {
  const rows = new Map<string, ModelInfo>();
  for (const line of output.split(/\r?\n/)) {
    const [id, label] = line.trim().split('\t');
    if (!label || !/^gemini-[\w.-]+$/.test(id)) continue;
    rows.set(id, { id, label, source: 'catalog', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] });
  }
  return [...rows.values()];
}

export async function discoverAntigravity(): Promise<AgentModels> {
  const cmd = antigravityBin();
  const out: AgentModels = { agent: 'antigravity', installed: false, models: [], defaultModel: ANTIGRAVITY_MODEL, discoveredVia: 'agy models' };
  if (!await which(cmd)) return { ...out, error: 'Antigravity CLI (agy) not found on PATH' };
  const [ver, catalogue] = await Promise.all(['--version', 'models'].map(arg => execText(cmd, [arg], { cwd: tmpdir() })));
  out.installed = true;
  out.version = ver.stdout.trim().split('\n')[0];
  if (catalogue.code === 0) out.models = parseAntigravityModels(catalogue.stdout);
  if (!out.models.length) out.error = redact(catalogue.stderr.trim() || 'No Gemini models returned. Run agy login and agy models.').slice(0, 300);
  return out;
}

function toolEvent(step: any, cwd: string): AgentStreamEvent {
  const info = step.tool_info ?? {};
  const name = String(step.tool_name || info.name || 'tool');
  const params = info.parameters ?? {};
  const path = params.TargetFile ?? params.AbsolutePath ?? params.SearchPath ?? params.DirectoryPath;
  const file = typeof path === 'string' ? displayPath(redact(path), cwd) : undefined;
  let kind: ActivityKind = 'tool';
  let title = name.replaceAll('_', ' ');
  if (name === 'run_command' && typeof params.CommandLine === 'string') {
    ({ kind, title } = classifyCommand(redact(params.CommandLine)));
  } else {
    if (/^write/.test(name)) kind = 'write';
    else if (/edit|replace/.test(name)) kind = 'edit';
    else if (/grep|find|search/.test(name)) kind = 'search';
    else if (/view|read|list/.test(name)) kind = 'read';
    if (file) title += ' ' + file;
  }
  const output = info.error?.message ?? info.output;
  return {
    t: 'tool', id: 'agy-' + step.step_index, kind, title: oneLine(redact(title)),
    state: info.error ? 'error' : step.state === 'DONE' ? 'ok' : 'running',
    ...(file ? { files: [file] } : {}),
    ...(typeof output === 'string' ? { output: redact(output).slice(-12000) } : {}),
  };
}

// Scope MCP permissions to this turn. Never edit the user's saved agy configuration.
async function permissions(cmd: string, opts: TurnOptions) {
  const deny: string[] = [];
  if (!opts.fullAccess && opts.access === 'read') deny.push('write_file(*)', 'command(*)');
  if (!opts.fullAccess && !opts.network) deny.push('read_url(*)', 'execute_url(*)');
  if (opts.reaEnabled && opts.fullAccess) {
    const list = await execText(cmd, ['mcp', 'list'], { cwd: opts.cwd, timeoutMs: 10000 });
    if (list.code === 0 && /\brea\s+\S+\s+enabled\b/.test(list.stdout)) {
      for (const row of list.stdout.trim().split('\n')) {
        const [server, , status] = row.trim().split(/\s+/);
        if (server !== 'rea' && status === 'enabled') deny.push('mcp(' + server + '/*)');
      }
    } else deny.push('mcp(*)');
  } else deny.push('mcp(*)');
  return JSON.stringify({ permissions: { deny } });
}

export class AntigravityAdapter implements AgentAdapter {
  readonly id = 'antigravity' as const;
  constructor(private readonly bin = antigravityBin()) {}

  async runTurn(opts: TurnOptions, emit: (event: AgentStreamEvent) => void): Promise<TurnResult> {
    const start = Date.now();
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
      '--no-server', '--model', opts.model, '--settings', await permissions(this.bin, opts)];
    if (opts.effort) args.push('--effort', opts.effort);
    if (opts.resumeId) args.push('--conversation', opts.resumeId);
    if (opts.fullAccess) args.push('--dangerously-skip-permissions');
    else args.push('--sandbox', '--mode', opts.access === 'write' ? 'accept-edits' : 'plan');
    for (const dir of opts.extraReadDirs ?? []) args.push('--add-dir', dir);
    const content = [opts.systemPrompt, opts.prompt, ...(opts.images ?? []).map(path => 'Attached image path: ' + path)].filter(Boolean).join('\n\n');
    const stdin = JSON.stringify({ event: 'user', message: { content } }) + '\n';
    let providerSessionId = opts.resumeId, model = opts.model, text = '', error = '', success = false;
    let usage: Partial<UsageTotals> = {};
    const blocks = new Map<string, string>();
    const r = await runProcess({
      cmd: this.bin, args, cwd: opts.cwd, stdin, env: agentEnv({ LINA_SESSION_ID: opts.sessionId }),
      signal: opts.signal, turnTimeoutMs: opts.turnTimeoutMs, idleTimeoutMs: opts.idleTimeoutMs,
      onLine(line) {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg?.event === 'init') {
          providerSessionId = msg.conversation_id || providerSessionId;
          model = msg.init?.model || model;
          emit({ t: 'started', providerSessionId, model });
        } else if (msg?.event === 'step_update' && msg.step_update) {
          const step = msg.step_update;
          if (step.step_type === 'tool') emit(toolEvent(step, opts.cwd));
          if (step.step_type !== 'agent_response') return;
          const msgId = 'agy-' + step.step_index;
          if (typeof step.text_delta === 'string' && step.text_delta) {
            blocks.set(msgId, (blocks.get(msgId) ?? '') + step.text_delta);
            emit({ t: 'text_delta', msgId, text: redact(step.text_delta) });
          }
          if (step.state === 'DONE' && blocks.has(msgId)) {
            emit({ t: 'text', msgId, text: redact(blocks.get(msgId)!) });
            blocks.delete(msgId);
          }
        } else if (msg?.event === 'result' && msg.result) {
          const result = msg.result;
          providerSessionId = result.conversation_id || providerSessionId;
          text = typeof result.response === 'string' ? redact(result.response) : '';
          error = String(result.error?.message || result.error || '');
          success = result.status === 'SUCCESS' && !error && !!text.trim();
          const u = result.usage ?? {};
          usage = { inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0, cachedInputTokens: u.cache_read_tokens ?? 0 };
          emit({ t: 'usage', usage });
        }
      },
    });
    const ok = success && r.exitCode === 0 && !r.aborted && !r.timedOut;
    const detail = error || r.stderrTail.trim().split('\n')[0] || 'Antigravity returned no completed response';
    return { ok, model, providerSessionId, text, usage, durationMs: Date.now() - start,
      ...(!ok ? { error: classifyError(this.id, detail, { ...r, stderr: r.stderrTail }) } : {}) };
  }
}
