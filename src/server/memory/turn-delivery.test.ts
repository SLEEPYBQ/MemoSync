import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_PROVIDERS } from '../../shared/types';
import { MemoryService } from './index';
import { memoryDeltaFromSnapshot, planMemoryInjection, snapshotMemoryInjection } from './injection';
import { planTurnMemoryDelivery } from './turn-delivery';

let dir: string;
let memory: MemoryService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'turn-delivery-'));
  memory = new MemoryService({ dbPath: ':memory:', dataDir: join(dir, 'data') });
});
afterEach(() => {
  memory.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('planTurnMemoryDelivery', () => {
  test('restricted selection: excluded content never reaches any provider block', () => {
    const selected = memory.store.create(
      { content: 'Keep buttons reachable', scope: 'project', projectId: 'p1', type: 'constraint', detail: 'LONG DETAIL BODY' },
      { actor: 'user' },
    );
    const secret = memory.store.create(
      { content: 'SYNTHETIC_SECRET_RULE', scope: 'project', projectId: 'p1', type: 'constraint' },
      { actor: 'user' },
    );
    const plan = planMemoryInjection({ memory, projectId: 'p1', restrictToIds: [selected.id] });
    for (const provider of AGENT_PROVIDERS) {
      const d = planTurnMemoryDelivery({
        provider, plan,
        expectedUses: [
          { id: selected.id, expectedUse: 'SELECTED_EXPECTED_USE' },
          { id: secret.id, expectedUse: 'UNSELECTED_EXPECTED_USE' },
        ],
        enforced: [{ id: secret.id, quote: 'UNSELECTED_QUOTE' }],
      });
      expect(d.ids).toEqual([selected.id]);
      // Claude deliberately ships no block — its system append + deltas carry it.
      if (provider !== 'claude') expect(d.block).toContain('Keep buttons reachable');
      expect(d.block).not.toContain('SYNTHETIC_SECRET_RULE');
      expect(d.block).not.toContain('UNSELECTED_EXPECTED_USE');
      expect(d.block).not.toContain('UNSELECTED_QUOTE');
      // The unselected expected use/enforced entry are dropped from metadata too.
      expect(d.expectedUses.map(use => use.id)).toEqual(provider === 'devin' || provider === 'omp' ? [] : [selected.id]);
      expect(d.enforced).toEqual([]);
    }
  });

  test('detail bodies ship only to antigravity; local ACP and the native four get headlines only', () => {
    const item = memory.store.create(
      { content: 'Headline rule', scope: 'project', projectId: 'p1', type: 'constraint', detail: 'SENSITIVE_LONG_FORM' },
      { actor: 'user' },
    );
    const plan = planMemoryInjection({ memory, projectId: 'p1' });
    for (const provider of AGENT_PROVIDERS) {
      const d = planTurnMemoryDelivery({ provider, plan });
      if (provider === 'antigravity') {
        expect(d.block).toContain(`Memory detail [${item.id}]:\nSENSITIVE_LONG_FORM`);
        expect(d.block.split('SENSITIVE_LONG_FORM')).toHaveLength(2);
      } else {
        expect(d.block).not.toContain('SENSITIVE_LONG_FORM');
      }
      if (provider === 'devin' || provider === 'omp') {
        expect(d.block).not.toContain('[+detail]');
        expect(d.block).not.toContain('expected to guide');
        expect(d.block).not.toContain('ENFORCED');
      }
    }
  });

  test('an analyzed local turn ships only selected uses and enforced ids — still no detail or quote history', () => {
    const selected = memory.store.create(
      { content: 'Keep buttons reachable', scope: 'project', projectId: 'p1', type: 'constraint', detail: 'SENSITIVE_LONG_FORM' },
      { actor: 'user' },
    );
    const dropped = memory.store.create(
      { content: 'Dropped rule', scope: 'project', projectId: 'p1', type: 'constraint' },
      { actor: 'user' },
    );
    const plan = planMemoryInjection({ memory, projectId: 'p1', restrictToIds: [selected.id] });
    for (const provider of ['devin', 'omp'] as const) {
      const d = planTurnMemoryDelivery({
        provider, plan, analyzed: true,
        expectedUses: [
          { id: selected.id, expectedUse: 'SELECTED_EXPECTED_USE' },
          { id: dropped.id, expectedUse: 'UNSELECTED_EXPECTED_USE' },
        ],
        enforced: [{ id: selected.id, quote: 'PRIVATE_VIOLATION_QUOTE' }, { id: dropped.id, quote: 'DROPPED_QUOTE' }],
      });
      expect(d.ids).toEqual([selected.id]);
      expect(d.expectedUses.map(use => use.id)).toEqual([selected.id]);
      expect(d.enforced.map(item => item.id)).toEqual([selected.id]);
      expect(d.block).toContain('Keep buttons reachable');
      expect(d.block).toContain('SELECTED_EXPECTED_USE');
      expect(d.block).toContain(`ENFORCED THIS RUN: [${selected.id}] MUST be followed.`);
      // Details, tools and quote history still never reach the CLI.
      expect(d.block).not.toContain('SENSITIVE_LONG_FORM');
      expect(d.block).not.toContain('PRIVATE_VIOLATION_QUOTE');
      expect(d.block).not.toContain('UNSELECTED_EXPECTED_USE');
      expect(d.block).not.toContain('DROPPED_QUOTE');
      expect(d.block).not.toContain('[+detail]');

      // The same inputs without the grant: a pure manual block.
      const manual = planTurnMemoryDelivery({
        provider, plan,
        expectedUses: [{ id: selected.id, expectedUse: 'SELECTED_EXPECTED_USE' }],
        enforced: [{ id: selected.id, quote: 'PRIVATE_VIOLATION_QUOTE' }],
      });
      expect(manual.expectedUses).toEqual([]);
      expect(manual.enforced).toEqual([]);
      expect(manual.block).not.toContain('SELECTED_EXPECTED_USE');
      expect(manual.block).not.toContain('expected to guide');
      expect(manual.block).not.toContain('ENFORCED');

      // The explicit interrupt-recovery correction still rides a manual block.
      const resumed = planTurnMemoryDelivery({
        provider, plan,
        resume: { memoryId: selected.id, correction: 'CORRECTION_TEXT' },
      });
      expect(resumed.block).toContain('RESUMING AN INTERRUPTED TURN');
      expect(resumed.block).toContain('CORRECTION_TEXT');
    }
  });

  test('claude gets filtered expected uses + enforced metadata but no second block', () => {
    const item = memory.store.create(
      { content: 'Rule', scope: 'project', projectId: 'p1', type: 'constraint' },
      { actor: 'user' },
    );
    const plan = planMemoryInjection({ memory, projectId: 'p1' });
    const d = planTurnMemoryDelivery({
      provider: 'claude', plan,
      expectedUses: [{ id: item.id, expectedUse: 'do it' }],
      enforced: [{ id: item.id, quote: 'violated' }],
      resume: { memoryId: item.id, enforce: true, correction: 'fix it' },
    });
    expect(d.block).toBe('');
    expect(d.expectedUses.map(use => use.id)).toEqual([item.id]);
    expect(d.enforced.map(e => e.id)).toEqual([item.id]);
    // an enforced resume whose memory left the confirmed set fails closed
    expect(() => planTurnMemoryDelivery({
      provider: 'claude', plan,
      resume: { memoryId: 'M-999', enforce: true, correction: 'fix it' },
    })).toThrow('effective Working Memory');
    expect(() => planTurnMemoryDelivery({
      provider: 'codex', plan,
      resume: { memoryId: 'M-999', enforce: true, correction: 'fix it' },
    })).toThrow('no longer in Working Memory');
  });

  test('a store edit after the snapshot cannot expand the turn delta', () => {
    const a = memory.store.create({ content: 'Rule A', scope: 'project', projectId: 'p1', type: 'constraint' }, { actor: 'user' });
    const b = memory.store.create({ content: 'Rule B', scope: 'project', projectId: 'p1', type: 'constraint' }, { actor: 'user' });
    const baseline = planMemoryInjection({ memory, projectId: 'p1' }).baseline;
    const snapshot = snapshotMemoryInjection({ memory, projectId: 'p1', restrictToIds: [a.id] });
    // Edit the unselected item AND add a new one AFTER the snapshot was taken.
    memory.store.update(b.id, { content: 'Rule B edited after admission' }, { actor: 'user' });
    const c = memory.store.create({ content: 'Rule C created after admission', scope: 'project', projectId: 'p1', type: 'constraint' }, { actor: 'user' });
    const delta = memoryDeltaFromSnapshot(snapshot, baseline, true);
    // The delta reflects only the admitted selection — the new/edited items
    // appear neither as added nor as ignore lines beyond the allowed ids.
    expect(delta.block).not.toContain('Rule C');
    expect(delta.block).not.toContain('Rule B edited');
    expect(delta.block).toContain(`ignore: [${b.id}]`);
    expect(delta.effectiveIds).toEqual([a.id]);
    expect(delta.visibleMemories.map(m => m.id)).not.toContain(c.id);
  });
});
