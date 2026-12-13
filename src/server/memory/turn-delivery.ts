// One guided-selection rendering for every provider: the confirmed plan's
// expected uses, enforced items and resume notices appended once, on top of
// each transport's own memory channel.
import type { AgentProvider } from '../../shared/types';
import { isLocalAcpProvider } from '../../shared/types';
import type { MemoryInjectionPlan } from './injection';
import { buildMemoryBlock } from './prompt';
import type { ExpectedMemoryUse } from './use-plan';

interface TurnMemoryInput {
  provider: AgentProvider;
  plan: MemoryInjectionPlan | null;
  expectedUses?: readonly ExpectedMemoryUse[];
  enforced?: readonly { id: string; quote?: string }[];
  resume?: { memoryId: string; enforce?: boolean; correction: string };
  /** Local ACP engines only: this turn holds the user's isolated-analysis
   * grant, so the confirmed expected uses and enforced ids may ride along.
   * Details, tools and quote history still never reach the CLI. */
  analyzed?: boolean;
}

export function planTurnMemoryDelivery(input: TurnMemoryInput) {
  const { provider, plan, resume } = input;
  const items = plan?.injectedMemories ?? [];
  const ids = items.map(m => m.id);
  const selected = new Set(ids);
  if (resume?.enforce && !selected.has(resume.memoryId)) {
    throw new Error(provider === 'claude'
      ? "The enforced memory is no longer in the current chat's effective Working Memory"
      : 'The enforced memory is no longer in Working Memory');
  }
  if (isLocalAcpProvider(provider)) {
    const expectedUses = input.analyzed
      ? (input.expectedUses ?? []).filter(use => selected.has(use.id))
      : [];
    const enforced = input.analyzed
      ? (input.enforced ?? []).filter(item => selected.has(item.id))
      : [];
    const block = [
      buildMemoryBlock({ memories: items.map(m => ({ ...m, detail: undefined })), tools: false }),
      expectedUses.length
        ? `How the selected memories are expected to guide this turn:\n${expectedUses.map(use => `[${use.id}] ${use.expectedUse}`).join('\n')}`
        : '',
      ...enforced.map(item => `ENFORCED THIS RUN: [${item.id}] MUST be followed.`),
      resume ? `RESUMING AN INTERRUPTED TURN: continue the existing conversation and completed work. Correction: ${resume.correction}` : '',
      resume?.enforce ? `ENFORCED THIS RUN: [${resume.memoryId}] MUST be followed. ${resume.correction}` : '',
    ].filter(Boolean).join('\n\n');
    return { ids, expectedUses, enforced, block };
  }
  const expectedUses = (input.expectedUses ?? []).filter(use => selected.has(use.id));
  const enforced = (input.enforced ?? []).filter(item => selected.has(item.id));
  // Claude already has its own cache-preserving system append + deltas and
  // custom guidance below; don't add a second block.
  if (provider === 'claude') return { ids, expectedUses, enforced, block: '' };
  const base = provider === 'antigravity' && plan
    ? [
        buildMemoryBlock({ memories: items, tools: false, conflicts: plan.conflicts, viewRevision: plan.view.revision }),
        ...items.filter(m => m.detail).map(m => `Memory detail [${m.id}]:\n${m.detail}`),
      ].filter(Boolean).join('\n\n')
    : plan?.block ?? '';
  const block = [
    base,
    expectedUses.length
      ? `How the selected memories are expected to guide this turn:\n${expectedUses.map(use => `[${use.id}] ${use.expectedUse}`).join('\n')}`
      : '',
    ...enforced.map(item => `ENFORCED THIS RUN: [${item.id}] MUST be followed.${item.quote ? ` Previous violation: ${item.quote}` : ''}`),
    resume ? `RESUMING AN INTERRUPTED TURN: continue the existing conversation and completed work. Correction: ${resume.correction}` : '',
    resume?.enforce ? `ENFORCED THIS RUN: [${resume.memoryId}] MUST be followed. ${resume.correction}` : '',
  ].filter(Boolean).join('\n\n');
  return { ids, expectedUses, enforced, block };
}
