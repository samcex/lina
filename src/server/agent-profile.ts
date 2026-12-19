import { AGENT_IDS, byAgent, peerOf, type AgentId, type Session, type Settings } from '../shared/types.js';
import type { RunnerState } from './runner.js';

/**
 * Adapt a loaded session to the host roster in memory. Merely browsing never
 * rewrites past messages, worktree paths, provider IDs or the saved session.
 * A later save persists the new assignments, retaining attribution of past work.
 */
export function applyAgentProfile(s: Session, settings: Settings, state?: RunnerState): void {
  const cfg = s.config;
  const active = (a: AgentId) => AGENT_IDS.includes(a);
  const slot = (a: AgentId) => active(a) ? a : peerOf('codex');
  cfg.models = byAgent(a => cfg.models[a] ?? settings.models[a]);
  const old = cfg.team;
  const roles = [cfg.developer, cfg.reviewer, old?.developer, old?.planner, old?.planCritic, ...(old?.reviewers ?? []), ...(cfg.participants ?? [])];
  if (roles.every(a => !a || active(a))) return;

  cfg.developer = slot(cfg.developer);
  cfg.reviewer = peerOf(cfg.developer);
  if (old) cfg.team = {
    planner: old.planner && (active(old.planner) ? old.planner : cfg.reviewer),
    planCritic: old.planCritic && active(old.planCritic) ? old.planCritic : null,
    developer: cfg.developer, reviewers: old.reviewers.length ? [cfg.reviewer] : [],
  };
  if (cfg.participants) cfg.participants = [...new Set(cfg.participants.map(slot))];
  if (s.chosenVariant) s.chosenVariant = slot(s.chosenVariant);
  // A two-way branch can be continued under another agent in its original directory.
  // Never collapse two existing worktrees into one.
  if (s.variants) {
    for (const id of Object.keys(s.variants) as AgentId[]) {
      const v = s.variants[id];
      if (!v || active(id) || s.variants[slot(id)]) continue;
      v.agent = slot(id);
      if (v.part) v.part.agent = v.agent;
      s.variants[v.agent] = v;
      delete s.variants[id];
    }
  }
  if (!state) return;
  for (const a of Object.keys(state.providerLimits ?? {}) as AgentId[]) {
    if (!active(a)) delete state.providerLimits![a];
  }
  for (const item of state.queue) if (item.target) item.target = slot(item.target);
  if (state.consult) state.consult.agent = slot(state.consult.agent);
  if (state.pendingTakeover) state.pendingTakeover.agent = slot(state.pendingTakeover.agent);
  for (let job = state.deferredReview; job; job = job.next) {
    if (!active(job.reviewer)) job.reviewer = peerOf(job.writer);
  }
  for (const item of state.findings) {
    if (item.owner) item.owner = slot(item.owner);
    if (item.variant) item.variant = slot(item.variant);
    if (!active(item.reviewerSlot ?? item.raisedBy)) item.reviewerSlot = cfg.reviewer;
  }
  for (const part of state.parts ?? []) part.agent = slot(part.agent);
  for (const table of [state.variantTests, state.reviewedHead, state.verdicts, state.variantSigs, state.lastTexts, state.lastWriters]) {
    if (!table) continue;
    for (const a of Object.keys(table) as AgentId[]) {
      if (String(a) === 'main' || active(a)) continue;
      if (!table[slot(a)]) Object.assign(table, { [slot(a)]: table[a] });
      delete table[a];
    }
  }
  state.done = state.done.map(key => key.split(':').map(k => k === 'claude' || k === 'freebuff' || k === 'antigravity' ? slot(k) : k).join(':'));
}
