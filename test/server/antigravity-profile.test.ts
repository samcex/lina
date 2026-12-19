import { afterAll, beforeAll, expect, it } from 'vitest';
import { makeRepo, setupEnv, waitUntil } from './helpers.js';
import type { RunnerState } from '../../src/server/runner.js';
import type { AgentId } from '../../src/shared/types.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = setupEnv();
writeFileSync(join(home, 'agent-profile'), 'antigravity\n');
await import('../../src/cli/profile.js');
const { AGENT_IDS, DELEGATION_TEAM } = await import('../../src/shared/types.js');
const { parseSlash } = await import('../../src/cli/slash.js');
const { panelAgentsFor } = await import('../../src/cli/team.js');
const { applyAgentProfile } = await import('../../src/server/agent-profile.js');
const { initialState } = await import('../../src/server/runner.js');
const { startServer } = await import('../../src/server/daemon.js');
const { LinaClient } = await import('../../src/shared/client.js');
const { MockAdapter } = await import('../../src/server/agents/mock.js');
const { setAdapterOverride } = await import('../../src/server/agents/index.js');
let srv: Awaited<ReturnType<typeof startServer>>;
let api: InstanceType<typeof LinaClient>;
beforeAll(async () => {
  srv = await startServer({ port: 0 });
  api = new LinaClient({ baseUrl: 'http://127.0.0.1:' + srv.port, token: srv.token });
});
afterAll(async () => { setAdapterOverride(null); await srv.close(); });

it('loads the two-agent profile, retains history and maps old assignments without sharing native IDs', async () => {
  expect(AGENT_IDS).toEqual(['codex', 'antigravity']);
  expect(parseSlash('/delegate')).toEqual({ type: 'team', team: DELEGATION_TEAM });
  expect(parseSlash('/models agy')).toEqual({ type: 'models', agent: 'antigravity' });
  expect(parseSlash('/live claude').type).toBe('error');
  const p = await api.addProject({ path: makeRepo() });
  const s = await api.createSession({ projectId: p.id, config: { mock: true } });
  expect(s.config.team).toEqual(DELEGATION_TEAM);
  expect(panelAgentsFor(s.config)).toEqual(AGENT_IDS);
  await expect(api.updateSession(s.id, { config: { developer: 'freebuff' } })).rejects.toThrow();
  await expect(api.send(s.id, '@agy take over')).rejects.toThrow('no current task');
  s.config.developer = 'freebuff';
  s.config.team = { developer: 'freebuff', planner: 'codex', planCritic: 'claude', reviewers: ['codex', 'claude'] };
  const st = initialState();
  st.providers['freebuff:developer@main'] = 'former';
  st.providerLimits = { claude: { until: Date.now() + 60000, message: 'old' } };
  st.deferredReview = { writer: 'codex', reviewer: 'claude', base: 'base', at: Date.now() };
  st.consult = { agent: 'freebuff', text: 'inspect' };
  applyAgentProfile(s, await api.getSettings(), st);
  expect(s.config.team).toEqual(DELEGATION_TEAM);
  expect(st.providers['antigravity:developer@main']).toBeUndefined();
  expect(st.providerLimits).toEqual({});
  expect(st.deferredReview.reviewer).toBe('antigravity');
  expect(st.consult.agent).toBe('antigravity');
});

it('switches to Codex on a quota error and returns to Antigravity for independent review automatically', async () => {
  const p = await api.addProject({ path: makeRepo() });
  const s = await api.createSession({ projectId: p.id, config: { mock: true, interactionMode: 'chat' } });
  const calls: AgentId[] = [];
  let reset = 0;
  setAdapterOverride(agent => ({ id: agent, async runTurn(opts, emit) {
    calls.push(agent);
    if (calls.length === 1) {
      reset = Date.now() + 1500;
      return { ok: false, text: '', usage: {}, durationMs: 0, error: { code: 'rate_limited', message: 'Individual quota reached', retryAt: reset } };
    }
    return new MockAdapter(agent, { delayMs: 0 }).runTurn(opts, emit);
  } }));
  await api.send(s.id, 'Build hello');
  await waitUntil(() => !!srv.manager.db.getSessionState<RunnerState>(s.id)?.deferredReview, 10000);
  expect(calls.slice(0, 2)).toEqual(['antigravity', 'codex']);
  expect(srv.manager.db.getSessionState<RunnerState>(s.id)?.deferredReview).toMatchObject({ writer: 'codex', reviewer: 'antigravity', at: reset + 1000 });
  await waitUntil(() => calls.filter(a => a === 'antigravity').length > 1, 15000);
  expect(Date.now()).toBeGreaterThanOrEqual(reset);
  expect(calls.every(a => AGENT_IDS.includes(a))).toBe(true);
  expect((await api.session(s.id)).events.filter(e => e.type === 'message' && e.actor === 'user')).toHaveLength(1);
});
