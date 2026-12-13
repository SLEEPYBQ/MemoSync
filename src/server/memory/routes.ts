import { uiJson } from "../../shared/ui-copy"
// HTTP routes for the memory layer — ported from MemoSync's Express router
// (apps/backend/src/routes/memory.ts) into Kanna's Bun.serve fetch-handler
// style: a single `handleMemoryRequest(req, url, memory)` that returns a
// Response for a matched `/api/memories*` route, or `null` to fall through.
//
// Envelope matches MemoSync: `{ data }` on success, `{ error: { code, message } }`
// on failure, so the ported frontend data layer works unchanged.
import type { ExpectedMemoryUse } from '../../shared/types';
import type { RevisionService } from './evolution';
import type { MemoryService } from './index';
import type { AttentionKind, MaintenanceService } from './maintenance';
import { shareMergeContext } from './maintenance';
import { CandidateDismissalTransitionError, RevisionConflictError, TraceCorrectionError } from './MemoryStore';
import { clearMemoryRemoval, recordMemoryConfirmation } from './confirmation';
import { rankMemories } from './retrieval';
import { handleNativeMemoryRequest } from './native-routes';
import type { NativeMemoryImportService } from './native-import';
import type { ReviseInjectionService } from './revise-injection';
import type { SanitizeService } from './sanitize';
import type { TransferService } from './transfer';
import { TRANSFER_DECLINED_PREFIX } from './transfer-detect';
import type { AbstractionLevel, MemoryItem, MemoryScope, MemoryStatus, MemoryTraceLabel, MemoryType } from './types';
import type { UsePlanService } from './use-plan';
import { flushTraceCorrections, type TraceCorrectionTransport } from './trace-correction-outbox';
import { readProjectSource } from './file-drift';

/** Optional LLM-backed services a caller can plug into the routes. */
export interface MemoryRouteServices {
  resolveProjectPath?: (projectId: string) => string | undefined;
  listProjectIds?: () => string[];
  nativeMemory?: NativeMemoryImportService;
  transfer?: TransferService | null;
  sanitize?: SanitizeService | null;
  /** Maintenance actions used by the in-chat Checkup and Board conflict resolution. */
  maintenance?: MaintenanceService | null;
  /** "Ask agent to revise" on the Step 2 gate (redesign 2026-08-07). */
  reviseInjection?: ReviseInjectionService | null;
  /** Turn-scoped explanation of how the agent should use selected memories. */
  usePlan?: UsePlanService | null;
  /** Audit-row "draft a fix" (redesign 2026-08-07). */
  revision?: RevisionService | null;

  auditAdmission?: (input: { chatId: string; memoryId: string }) => string | null;
  traceCorrection?: TraceCorrectionTransport;
  /** Server-held pool for the exact active Working Memory preview. */
  workingMemoryPool?: (input: { chatId: string; previewId: string }) => string[] | null;
  /** Server-authoritative expected-use planner for one exact pending preview. */
  workingMemoryUsePlan?: (input: {
    chatId: string;
    previewId: string;
    selectedIds: string[];
  }) => Promise<ExpectedMemoryUse[]>;
  workingMemoryRevise?: (input: { chatId: string; previewId: string; instruction: string; selectedIds: string[] }) => Promise<import('./revise-injection').ReviseInjectionResult>;
}

const MEMORY_SCOPES: MemoryScope[] = ['personal', 'project', 'session'];
const MEMORY_TYPES: MemoryType[] = ['constraint', 'preference', 'lesson', 'fact'];
const MEMORY_STATUSES: MemoryStatus[] = ['active', 'candidate', 'archived', 'discarded'];
const ABSTRACTION_LEVELS: AbstractionLevel[] = ['concrete', 'contextual', 'general'];

/** All HTTP mutations are user actions (the UI is the user's surface). */
const UI_ACTOR = { actor: 'user' as const };

class RouteError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

function assertEnum(value: unknown, allowed: readonly string[], field: string): void {
  if (value !== undefined && !allowed.includes(value as string)) {
    throw new RouteError(400, 'BAD_REQUEST', `invalid ${field}: ${String(value)}`);
  }
}
function assertString(value: unknown, field: string): void {
  if (value !== undefined && typeof value !== 'string') {
    throw new RouteError(400, 'BAD_REQUEST', `${field} must be a string`);
  }
}
function assertNumber(value: unknown, field: string): void {
  if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
    throw new RouteError(400, 'BAD_REQUEST', `${field} must be a number`);
  }
}

function normalizeExpiry(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new RouteError(400, 'BAD_REQUEST', 'Invalid expiry date');
  }
  if (Date.parse(value) <= Date.now()) throw new RouteError(400, 'BAD_REQUEST', 'Expiry must be a future date');
  return new Date(value).toISOString();
}

function guardMemoryReview(req: Request, item: { version: number; status: string }) {
  const expected = req.headers.get('X-MemoSync-Review');
  if (expected !== null && expected !== `${item.version}:${item.status}`) {
    throw new RouteError(409, 'CONFLICT', 'This memory changed on another screen. Reload and review it again.');
  }
}

function controlSurface(value: unknown): 'board' | 'chat_gate' | undefined;
function controlSurface(value: unknown, chatArchive: true): 'board' | 'chat_gate' | 'chat_citation' | 'chat_audit' | undefined;
function controlSurface(value: unknown, chatArchive = false): 'board' | 'chat_gate' | 'chat_citation' | 'chat_audit' | undefined {
  if (value === undefined) return undefined;
  if (value === 'board' || value === 'chat_gate') return value;
  if (chatArchive && (value === 'chat_citation' || value === 'chat_audit')) return value;
  throw new RouteError(400, 'BAD_REQUEST', chatArchive
    ? 'surface must be board, chat_gate, chat_citation or chat_audit'
    : 'surface must be board or chat_gate');
}

const ok = <T>(data: T, status = 200): Response => uiJson({ data }, { status });
const fail = (status: number, code: string, message: string): Response =>
  uiJson({ error: { code, message } }, { status });

async function readBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const b = await req.json();
    return b && typeof b === 'object' ? (b as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Handle an `/api/memories*` request. Returns a Response when the path belongs
 * to the memory API (matched or a 4xx/5xx for a bad request), or `null` when
 * the path is not a memory route (so the caller falls through to other handlers).
 */
export async function handleMemoryRequest(
  req: Request,
  url: URL,
  memory: MemoryService,
  services: MemoryRouteServices = {},
): Promise<Response | null> {
  const { pathname } = url;
  if (pathname !== '/api/memories' && !pathname.startsWith('/api/memories/')) return null;
  const nativeResponse = await handleNativeMemoryRequest(req, url, services.nativeMemory);
  if (nativeResponse) return nativeResponse;
  if (pathname === '/api/memories/summary' || pathname.startsWith('/api/memories/summary/')) {
    return fail(404, 'NOT_FOUND', 'route not found');
  }

  const decorateArchive = (item: MemoryItem): MemoryItem => memory.store.nonRevokingArchiveReason(item) === 'trace_correction'
    ? { ...item, invalidatedRevision: true } : item;
  const decorate = (item: MemoryItem): MemoryItem => {
    const refs = memory.fileDrift.refsFor([item.id]).get(item.id);
    const withRefs = refs?.length ? { ...item, fileRefs: refs } : item;
    return decorateArchive(memory.team.decorate(withRefs));
  };
  const assertNotTeam = (id: string) => {
    if (memory.store.isTeamLinked(id)) throw new RouteError(409, 'CONFLICT', 'Team rules change through .memosync/team.md');
  };
  const baseline = (item: MemoryItem) => {
    if (item.scope !== 'project' || !item.projectId) return;
    const path = services.resolveProjectPath?.(item.projectId);
    if (path) memory.fileDrift.baseline(item.id, path);
  };
  try {
    if (pathname === '/api/memories/team-status' && req.method === 'GET') {
      const projectId = url.searchParams.get('projectId');
      if (!projectId) throw new RouteError(400, 'BAD_REQUEST', 'projectId is required');
      return ok(memory.team.status(projectId, services.resolveProjectPath?.(projectId)));
    }

    const teamAction = pathname.match(/^\/api\/memories\/([^/]+)\/team\/(publish|propose|unshare)$/);
    if (teamAction && req.method === 'POST') {
      const id = decodeURIComponent(teamAction[1]!);
      const item = memory.store.getById(id);
      if (!item) throw new RouteError(404, 'NOT_FOUND', `memory not found: ${id}`);
      const path = item.projectId ? services.resolveProjectPath?.(item.projectId) : undefined;
      if (!path) throw new RouteError(409, 'CONFLICT', 'Project has no local path');
      const body = teamAction[2] === 'propose' ? await readBody(req) : {};
      if (teamAction[2] === 'propose' && typeof body.content !== 'string') throw new RouteError(400, 'BAD_REQUEST', 'content is required');
      try {
        const updated = teamAction[2] === 'publish' ? memory.team.publish(id, path, UI_ACTOR)
          : teamAction[2] === 'propose' ? memory.team.propose(id, body.content as string, path, UI_ACTOR)
            : memory.team.unshare(id, path, UI_ACTOR);
        memory.team.queueNotice(item.projectId!, memory.team.syncProject(item.projectId!, path));
        memory.expireDue();
        memory.fileDrift.syncProject(item.projectId!, path);
        return ok(decorate(memory.store.getById(updated.id)!));
      } catch (error) {
        throw new RouteError(409, 'CONFLICT', error instanceof Error ? error.message : 'Team file update failed');
      }
    }
    // GET /api/memories/search?q=&project=&k=
    if (pathname === '/api/memories/search') {
      if (req.method !== 'GET') return fail(405, 'METHOD_NOT_ALLOWED', 'use GET');
      memory.expireDue();
      const q = url.searchParams.get('q') ?? '';
      const project = url.searchParams.get('project') || undefined;
      const k = Math.min(20, Math.max(1, Number(url.searchParams.get('k')) || 6));
      if (!q.trim()) return ok({ query: q, memories: [] });
      const pool = [
        ...memory.store.list({ scope: 'personal', status: 'active' }),
        ...memory.store.list({ scope: 'project', projectId: project, status: 'active' }),
      ];
      const memories = rankMemories(q, pool)
        .slice(0, k)
        .map(({ memory: m, score }) => ({
          id: m.id,
          content: m.content,
          scope: m.scope,
          type: m.type,
          topic: m.topic,
          usageCount: m.usageCount,
          score: Number(score.toFixed(3)),
        }));
      return ok({ query: q, memories });
    }

    // GET /api/memories/needs-attention?project= — memories a drift event has
    // left contested (target of a conflicts_with), each with the item(s) that
    // supersede it. Backs the Board "needs attention" section (A1). Read-only.
    if (pathname === '/api/memories/needs-attention') {
      if (req.method !== 'GET') return fail(405, 'METHOD_NOT_ALLOWED', 'use GET');
      const project = url.searchParams.get('project') || undefined;
      const items = memory.store.listConflicted(project).map((m) => ({
        memory: m,
        supersededBy: memory.store.getSupersedingItems(m.id),
      }));
      return ok({ items });
    }

    // POST /api/memories/working-memory-selection — semantic evidence for a
    // user-observed Add/Remove toggle. Selection remains client-local
    // until Start; this route records the control act without creating a
    // second selection store.
    if (pathname === '/api/memories/working-memory-selection') {
      if (req.method !== 'POST') return fail(405, 'METHOD_NOT_ALLOWED', 'use POST');
      const b = await readBody(req);
      if (typeof b.operationId !== 'string' || !b.operationId.trim()) {
        throw new RouteError(400, 'BAD_REQUEST', 'operationId is required');
      }
      if (typeof b.chatId !== 'string' || !b.chatId) throw new RouteError(400, 'BAD_REQUEST', 'chatId is required');
      if (typeof b.previewId !== 'string' || !b.previewId) throw new RouteError(400, 'BAD_REQUEST', 'previewId is required');
      if (typeof b.memoryId !== 'string' || !b.memoryId) throw new RouteError(400, 'BAD_REQUEST', 'memoryId is required');
      if (typeof b.clientTimestamp !== 'string' || !b.clientTimestamp) {
        throw new RouteError(400, 'BAD_REQUEST', 'clientTimestamp is required');
      }
      if (b.action !== 'add' && b.action !== 'remove') {
        throw new RouteError(400, 'BAD_REQUEST', 'action must be add or remove');
      }

        const pool = services.workingMemoryPool?.({ chatId: b.chatId, previewId: b.previewId });
        const durable = b.action === 'remove' && Boolean(pool?.includes(b.memoryId));
        if (durable) recordMemoryConfirmation(memory.store, b.chatId, [], [b.memoryId]);
        if (b.action === 'add' && pool?.includes(b.memoryId)) clearMemoryRemoval(memory.store, b.chatId, b.memoryId);
        memory.logger.event({
          type: 'memory.working_memory_selection',
          eventId: b.operationId,
          clientTimestamp: b.clientTimestamp,
          chatId: b.chatId,
          sessionId: b.chatId,
          previewId: b.previewId,
          memoryId: b.memoryId,
          action: b.action,
        });
        return ok({ observed: true, durable });

    }
    // GET /api/memories/muted — the dismissal fingerprints, joined to their
    // discarded rows. POST /api/memories/muted/:id/unmute lifts only rows that
    // report canUnmute; sensitive secure erasure is permanent.
    if (pathname === '/api/memories/muted') {
      if (req.method !== 'GET') return fail(405, 'METHOD_NOT_ALLOWED', 'use GET');
      return ok({ items: memory.store.listMutedProposals() });
    }
    const unmuteMatch = pathname.match(/^\/api\/memories\/muted\/([^/]+)\/unmute$/);
    if (unmuteMatch && req.method === 'POST') {
      const id = decodeURIComponent(unmuteMatch[1]);
      const lifted = memory.store.unmuteProposal(id);
      if (!lifted) throw new RouteError(404, 'NOT_FOUND', `no muted proposal for ${id}`);
      memory.logger.event({ type: 'memory.decision', action: 'unmute', id, via: 'ui' });
      return ok({ ok: true });
    }

    // Collection: /api/memories
    if (pathname === '/api/memories') {
      if (req.method === 'GET') {
        memory.expireDue();
        const scope = url.searchParams.get('scope') ?? undefined;
        const projectId = url.searchParams.get('projectId') ?? undefined;
        const sessionId = url.searchParams.get('sessionId') ?? undefined;
        const status = url.searchParams.get('status') ?? undefined;
        let items = memory.store.list({
          scope: scope as MemoryScope | undefined,
          projectId,
          sessionId,
          status: status as MemoryStatus | undefined,
        });
        const syncFileRefs = url.searchParams.get('syncFileRefs');
        const verifyContents = syncFileRefs === '1';
        const syncProjects = projectId ? [projectId] : verifyContents || syncFileRefs === 'metadata'
          ? [...new Set([...items.flatMap(item => item.scope === 'project' && item.projectId ? [item.projectId] : []), ...(services.listProjectIds?.() ?? [])])] : [];
        for (const id of syncProjects) {
          const path = services.resolveProjectPath?.(id);
          if (path) {
            memory.team.queueNotice(id, memory.team.syncProject(id, path));
            memory.expireDue();
            memory.fileDrift.syncProject(id, path, { verifyContents });
          }
        }
        if (syncProjects.length) items = memory.store.list({ scope: scope as MemoryScope | undefined, projectId, sessionId, status: status as MemoryStatus | undefined });
        const fileRefs = memory.fileDrift.refsFor(items.map(item => item.id));
        const teamRefs = memory.team.refsFor(items.map(item => item.id));
        // Health decoration: the latest trace verdict per item (Board dot).
        const traceLabels = memory.store.latestTraceLabels();
        const corrected = memory.store.latestTraceCorrections();
        return ok(
          items.map((m) => {
            let out = traceLabels.has(m.id) ? { ...m, lastTraceLabel: traceLabels.get(m.id), lastTraceCorrected: corrected.has(m.id) } : m;
            const refs = fileRefs.get(m.id);
            if (refs?.length) out = { ...out, fileRefs: refs };
            const team = teamRefs.get(m.id);
            if (team) out = { ...out, team };
            // Revision decoration: a pending candidate that proposes to replace
            // an existing memory carries its target so the review card can show
            // the before → after contrast.
            if (out.status === 'candidate') {
              const target = memory.store.revisionTargetOf(out.id);
              if (target) out = { ...out, revisionOf: { id: target.id, content: target.content } };
            }
            return decorateArchive(out);
          }),
        );
      }
      if (req.method === 'POST') {
        const b = await readBody(req);
        const surface = controlSurface(b.surface);
        const via = surface ?? 'ui';
        if (!b.content || !b.scope) {
          throw new RouteError(400, 'BAD_REQUEST', 'content and scope are required');
        }
        // `type` stays a DB column (capture still classifies), but the UI no
        // longer surfaces it — manual creations default to 'fact'.
        if (b.type === undefined) b.type = 'fact';
        assertEnum(b.scope, MEMORY_SCOPES, 'scope');
        assertEnum(b.type, MEMORY_TYPES, 'type');
        assertEnum(b.status, MEMORY_STATUSES, 'status');
        assertEnum(b.abstractionLevel, ABSTRACTION_LEVELS, 'abstractionLevel');
        assertString(b.content, 'content');
        assertString(b.detail, 'detail');
        assertString(b.projectId, 'projectId');
        assertString(b.sessionId, 'sessionId');
        assertString(b.topic, 'topic');
        assertString(b.provenanceSessionId, 'provenanceSessionId');
        assertNumber(b.provenanceTurn, 'provenanceTurn');
        const expiresAt = normalizeExpiry(b.expiresAt);
        if (b.scope === 'project' && !b.projectId) {
          throw new RouteError(400, 'BAD_REQUEST', "scope 'project' requires projectId");
        }
        if (b.scope === 'session' && !b.sessionId) {
          throw new RouteError(400, 'BAD_REQUEST', "scope 'session' requires sessionId");
        }
        const created = await (() => memory.store.create({
            content: b.content as string,
            detail: b.detail as string | undefined,
            abstractionLevel: b.abstractionLevel as AbstractionLevel | undefined,
            sensitive: b.sensitive === true,
            scope: b.scope as MemoryScope,
            type: b.type as MemoryType,
            status: b.status as MemoryStatus | undefined,
            expiresAt,
            projectId: b.projectId as string | undefined,
            sessionId: b.sessionId as string | undefined,
            topic: b.topic as string | undefined,
            provenanceSessionId: b.provenanceSessionId as string | undefined,
            provenanceTurn: b.provenanceTurn as number | undefined,
          }, UI_ACTOR))();
        baseline(created);
        // Decision first, projection second: syncProjection may ingest a dirty
        // file and emit derived events — the causal order in the log must be
        // decision → derived, never the reverse.
        memory.logger.event({ type: 'memory.decision',  action: 'create', id: created.id, toScope: created.scope, via });
        // Candidates are projected too (Pending review section), so every
        // create refreshes the file, not just active ones.
        memory.syncProjection(created.projectId);
        return ok(decorate(created), 201);
      }
      return fail(405, 'METHOD_NOT_ALLOWED', 'use GET or POST');
    }

    // Session exclusion set (REDESIGN D7): GET/PUT
    // /api/memories/session-exclusions/:sessionId — the ids muted for this
    // session. Default (no row / []) = everything active injects.
    const exclusionsMatch = pathname.match(/^\/api\/memories\/session-exclusions\/([^/]+)$/);
    if (exclusionsMatch) {
      const sessionId = decodeURIComponent(exclusionsMatch[1]);
      if (req.method === 'GET') {
        return ok({ sessionId, ids: memory.store.getSessionExclusions(sessionId) });
      }
      if (req.method === 'PUT') {
        const b = await readBody(req);
        if (!Array.isArray(b.ids) || b.ids.some((x) => typeof x !== 'string')) {
          throw new RouteError(400, 'BAD_REQUEST', 'ids must be an array of memory id strings');
        }
        const ids = b.ids as string[];
        memory.store.setSessionExclusions(sessionId, ids);
        memory.logger.event({ type: 'memory.exclude', sessionId, ids });
        return ok({ sessionId, ids });
      }
      return fail(405, 'METHOD_NOT_ALLOWED', 'use GET or PUT');
    }

    // POST /api/memories/find-duplicates { projectId? }
    if (pathname === '/api/memories/find-duplicates' && req.method === 'POST') {
      const b = await readBody(req);
      const projectId = typeof b.projectId === 'string' ? b.projectId : undefined;
      const active = memory.store
        .list({ status: 'active' })
        .filter((m) => (projectId ? m.scope === 'personal' || m.projectId === projectId : true));
      const groups = new Map<string, MemoryItem[]>();
      for (const m of active) {
        const key = m.content.trim().toLowerCase().replace(/\s+/g, ' ');
        const arr = groups.get(key);
        if (arr) arr.push(m);
        else groups.set(key, [m]);
      }
      const duplicates = [...groups.values()].filter((g) => g.length > 1);
      return ok({ duplicates });
    }

    // POST /api/memories/merge-duplicates { ids, keepId }
    if (pathname === '/api/memories/merge-duplicates' && req.method === 'POST') {
      const b = await readBody(req);
      const ids = b.ids;
      const keepId = b.keepId;
      if (!Array.isArray(ids) || !keepId || typeof keepId !== 'string') {
        throw new RouteError(400, 'BAD_REQUEST', 'ids[] and keepId are required');
      }
      const keep = memory.store.getById(keepId);
      if (!keep) throw new RouteError(404, 'NOT_FOUND', `memory not found: ${keepId}`);
      for (const id of [keepId, ...ids]) if (typeof id === 'string') assertNotTeam(id);
      const affected = new Set<string | undefined>([keep.projectId]);
      for (const id of ids as string[]) {
        const dup = id !== keepId ? memory.store.getById(id) : null;
        if (dup) {
          affected.add(dup.projectId);
          memory.store.archive(id, UI_ACTOR);
        }
      }
      for (const p of affected) memory.syncProjection(p);
      return ok(decorate(memory.store.getById(keepId)!));
    }

    // GET /api/memories/:id/history — the full append-only version/usage log
    // (SPEC §4.11 option 乙): every change with before→after + actor + session,
    // and every use.
    const histMatch = pathname.match(/^\/api\/memories\/([^/]+)\/history$/);
    if (histMatch && req.method === 'GET') {
      const id = decodeURIComponent(histMatch[1]);
      const mem = memory.store.getById(id);
      if (!mem) throw new RouteError(404, 'NOT_FOUND', `memory not found: ${id}`);
      return ok({ memory: decorate(mem), events: memory.store.getEvents(id) });
    }

    // POST /api/memories/:id/revert { toSeq } — roll back to a prior version
    // (a change event's snapshot). History is preserved; the rollback itself
    // is appended as a 'revert' event.
    const revertMatch = pathname.match(/^\/api\/memories\/([^/]+)\/revert$/);
    if (revertMatch && req.method === 'POST') {
      const id = decodeURIComponent(revertMatch[1]);
      const b = await readBody(req);
      const existing = memory.store.getById(id);
      if (!existing) throw new RouteError(404, 'NOT_FOUND', `memory not found: ${id}`);
      guardMemoryReview(req, existing);
      assertNotTeam(id);
      if (typeof b.toSeq !== 'number' || !Number.isFinite(b.toSeq)) {
        throw new RouteError(400, 'BAD_REQUEST', 'toSeq (a history event seq) is required');
      }
      const surface = controlSurface(b.surface);
      const via = surface ?? 'ui';
      const reverted = await (() => {
          try {
            return memory.store.rollback(id, b.toSeq as number, UI_ACTOR);
          } catch (e) {
            if (e instanceof CandidateDismissalTransitionError || e instanceof RevisionConflictError) throw e;
            throw new RouteError(400, 'BAD_REQUEST', e instanceof Error ? e.message : 'rollback failed');
          }
        })();
      memory.logger.event({
        type: 'memory.decision',

        action: 'revert',
        id,
        fromScope: existing.scope,
        toScope: reverted.scope,
        via,
      });
      memory.syncProjection(existing.projectId);
      baseline(reverted);
      if (reverted.projectId !== existing.projectId) memory.syncProjection(reverted.projectId);
      return ok(decorateArchive(reverted));
    }

    // POST /api/memories/attention-resolve { kind, id, action, otherId? }
    // — the gate attention row's domain actions: validated against live
    // state, logged as memory.attention (never a generic edit).
    // conflict/revision/stale: action keep|archive. redundant: action
    // merge|keep with otherId (merge → LLM-drafted merge proposal on the
    // review lane; keep → similar_to acknowledgment, pair never re-rides).
    // POST /api/memories/pay-attention { id, sessionId } — audit follow-up ①:
    // the memory is right, the agent didn't comply. Queue the id; the NEXT
    // turn's injected list seeds it (source "pay attention") and the boot
    // reminder names it. Consumed once.
    if (pathname === '/api/memories/pay-attention' && req.method === 'POST') {
      const b = await readBody(req);
      if (typeof b.id !== 'string' || !b.id) throw new RouteError(400, 'BAD_REQUEST', 'id is required');
      if (typeof b.sessionId !== 'string' || !b.sessionId) throw new RouteError(400, 'BAD_REQUEST', 'sessionId is required');
      if (!services.auditAdmission) {
        throw new RouteError(503, 'NOT_AVAILABLE', 'Audit admission is unavailable');
      }
      const refusal = services.auditAdmission({ chatId: b.sessionId, memoryId: b.id });
      if (refusal) throw new RouteError(409, 'ENFORCE_NOT_ALLOWED', refusal);
      const item = memory.store.getById(b.id);
      if (!item || item.status !== 'active') throw new RouteError(409, 'CONFLICT', 'only an active memory can be flagged');
      // Enforce (renamed from pay-attention, 2026-08-19 D1): entries carry the
      // violation quote so next run's order can cite the evidence. Legacy
      // queues of bare id strings still normalize on read.
      const quote = typeof b.quote === 'string' && b.quote.trim() ? b.quote.trim().slice(0, 300) : undefined;
      const operationId = typeof b.operationId === 'string' ? b.operationId : undefined;
      await (() => {
          const key = `pay_attention:${b.sessionId}`;
          const current = memory.store.getKv<Array<string | { id: string; quote?: string }>>(key) ?? [];
          const has = current.some((e) => (typeof e === 'string' ? e : e.id) === b.id);
          if (!has) memory.store.setKv(key, [...current, { id: b.id, ...(quote ? { quote } : {}) }]);
        })();
      memory.logger.event({
        type: 'memory.audit_action',

        chatId: b.sessionId,
        ...(operationId ? { operationId } : {}),
        id: b.id,
        action: 'enforce',
      });
      return ok({ queued: b.id });
    }

    // POST /api/memories/:id/draft-revision { sessionId? } — audit follow-up
    // ②: the memory itself is at fault. Draft a fix immediately (no streak
    // required); the proposal parks for the next step-one gate.
    const draftMatch = pathname.match(/^\/api\/memories\/([^/]+)\/draft-revision$/);
    if (draftMatch && req.method === 'POST') {
      if (!services?.revision) throw new RouteError(503, 'NO_LLM', 'revision drafting needs the LLM service');
      const id = decodeURIComponent(draftMatch[1]);
      const b = await readBody(req);
      const sessionId = typeof b.sessionId === 'string' ? b.sessionId : undefined;

      if (services.auditAdmission) {
        if (!sessionId) throw new RouteError(400, 'BAD_REQUEST', 'sessionId is required');
        const refusal = services.auditAdmission({ chatId: sessionId, memoryId: id });
        if (refusal) throw new RouteError(409, 'AUDIT_ACTION_NOT_ALLOWED', refusal);
      }
      const operationId = typeof b.operationId === 'string' ? b.operationId : undefined;
      const proposal = await (async () => {
          const drafted = await services.revision!.draftFor(id, { sessionId });
          if (!drafted) {
            throw new RouteError(409, 'CONFLICT', 'no fix could be drafted (open revision, unchanged draft, or the memory moved)');
          }
          return drafted;
        })();
      memory.logger.event({
        type: 'memory.audit_action',
        sessionId,
        ...(operationId ? { operationId } : {}),
        id,
        action: 'draft_fix',
      });
      return ok(proposal);
    }

    // POST /api/memories/revise-injection { instruction, selectedIds, poolIds }
    // — the Step 2 card's talking assistant: instructions change the
    // selection, questions get answered; either way a reply comes back. Pure
    // suggestion machinery: nothing is persisted here; the gate's Start is
    // the only commit point.
    if (pathname === '/api/memories/revise-injection' && req.method === 'POST') {
      if (!services?.reviseInjection) throw new RouteError(503, 'NO_LLM', 'injection revision needs the LLM service');
      const b = await readBody(req);
      if (typeof b.instruction !== 'string' || !b.instruction.trim()) {
        throw new RouteError(400, 'BAD_REQUEST', 'instruction is required');
      }
      const requestedPoolIds = Array.isArray(b.poolIds) ? b.poolIds.filter((x): x is string => typeof x === 'string') : [];
      const requestedIds = Array.isArray(b.selectedIds) ? b.selectedIds.filter((x): x is string => typeof x === 'string') : [];
      const sessionId = typeof b.sessionId === 'string' ? b.sessionId : undefined;
      const previewId = typeof b.previewId === 'string' ? b.previewId : undefined;
      let effectivePoolIds = requestedPoolIds;

      if (services.workingMemoryPool) {
        if (!sessionId || !previewId) throw new RouteError(400, 'BAD_REQUEST', 'sessionId and previewId are required');
        const pool = services.workingMemoryPool({ chatId: sessionId, previewId });
        if (!pool) throw new RouteError(409, 'WORKING_MEMORY_NOT_ACTIVE', 'This Working Memory selection is no longer active.');
        effectivePoolIds = pool;
      }
      const effectivePool = new Set(effectivePoolIds);
      const pool = effectivePoolIds
        .map((id) => memory.store.getById(id))
        .filter((m): m is NonNullable<typeof m> => Boolean(m && m.status === 'active'))
        .map((m) => ({ id: m.id, content: m.content }));
      const livePoolIds = pool.map((item) => item.id);
      const requestedSelection = new Set(requestedIds);
      const effectiveIds = livePoolIds.filter((id) => effectivePool.has(id) && requestedSelection.has(id));
      const operationId = typeof b.operationId === 'string' ? b.operationId : undefined;
      const result = await (() => services.workingMemoryRevise && sessionId && previewId
          ? services.workingMemoryRevise({ chatId: sessionId, previewId, instruction: b.instruction as string, selectedIds: effectiveIds })
          : services.reviseInjection!.revise({ instruction: b.instruction as string, pool, selectedIds: effectiveIds }))();
      const revisedSelection = new Set(result.selectedIds);
      const livePool = new Set(livePoolIds);
      const effectiveResult = {
        ...result,
        selectedIds: livePoolIds.filter((id) => revisedSelection.has(id)),
        ...(result.expectedUses ? { expectedUses: result.expectedUses.filter((use) => livePool.has(use.id)) } : {}),
      };
      // The Adjusting-stage act itself (selection still commits via Start →
      // memory.preview; without this the instruction would leave no trace).
      const before = new Set(effectiveIds);
      memory.logger.event({
        type: 'memory.revise_injection',
        ...(operationId ? { operationId } : {}),
        sessionId,
        instruction: b.instruction.trim(),
        beforeIds: effectiveIds,
        afterIds: effectiveResult.selectedIds,
        changed: effectiveResult.selectedIds.length !== effectiveIds.length || effectiveResult.selectedIds.some((id) => !before.has(id)),
      });
      return ok(effectiveResult);
    }

    if (pathname === '/api/memories/plan-injection-uses' && req.method === 'POST') {
      const b = await readBody(req);
      const selectedIds = Array.isArray(b.selectedIds)
        ? b.selectedIds.filter((id): id is string => typeof id === 'string')
        : [];
      const seen = new Set<string>();
      const uniqueIds = selectedIds.filter((id) => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      if (services.workingMemoryUsePlan) {
        if (typeof b.sessionId !== 'string' || typeof b.previewId !== 'string') {
          throw new RouteError(400, 'BAD_REQUEST', 'sessionId and previewId are required');
        }
        const context = { chatId: b.sessionId, previewId: b.previewId };
        const pool = services.workingMemoryPool?.(context);
        if (services.workingMemoryPool && !pool) throw new RouteError(409, 'WORKING_MEMORY_NOT_ACTIVE', 'This Working Memory selection is no longer active.');
        return ok(await services.workingMemoryUsePlan({ ...context, selectedIds: pool ? uniqueIds.filter(id => pool.includes(id)) : uniqueIds }));
      }

      if (!services.usePlan) throw new RouteError(503, 'NO_LLM', 'memory use planning needs the LLM service');
      if (typeof b.task !== 'string') throw new RouteError(400, 'BAD_REQUEST', 'task is required');
      const memories = uniqueIds
        .map((id) => memory.store.getById(id))
        .filter((item): item is NonNullable<typeof item> => Boolean(item && item.status === 'active'))
        .map((item) => ({ id: item.id, content: item.content, hasDetail: Boolean(item.detail) }));
      return ok(await services.usePlan.plan({ task: b.task, memories }));
    }

    if (pathname === '/api/memories/attention-resolve' && req.method === 'POST') {
      if (!services?.maintenance) throw new RouteError(404, 'NOT_AVAILABLE', 'maintenance is unavailable');
      const b = await readBody(req);
      const kind = b.kind as AttentionKind;
      if (kind !== 'conflict' && kind !== 'stale' && kind !== 'redundant') {
        throw new RouteError(400, 'BAD_REQUEST', 'kind must be conflict | redundant | stale');
      }
      if (typeof b.id !== 'string' || !b.id) throw new RouteError(400, 'BAD_REQUEST', 'id is required');
      if (req.headers.has('X-MemoSync-Review')) {
        const reviewed = memory.store.getById(b.id);
        if (!reviewed) throw new RouteError(409, 'CONFLICT', 'Memory no longer available.');
        guardMemoryReview(req, reviewed);
        if (typeof b.otherId === 'string') {
          const other = memory.store.getById(b.otherId);
          if (!other || b.otherReview !== `${other.version}:${other.status}`) throw new RouteError(409, 'CONFLICT', 'The other memory changed. Reload and review again.');
        }
      }
      const sessionId = typeof b.sessionId === 'string' ? b.sessionId : undefined;
      const surface = controlSurface(b.surface);
      const meta = { ...UI_ACTOR, sessionId, surface,  };

      if (kind === 'redundant') {
        if (typeof b.otherId !== 'string' || !b.otherId) {
          throw new RouteError(400, 'BAD_REQUEST', 'otherId is required for a redundant pair');
        }
        if (b.action !== 'merge' && b.action !== 'keep' && b.action !== 'archive') {
          throw new RouteError(400, 'BAD_REQUEST', "action must be 'merge', 'keep' or 'archive'");
        }
        return await (async () => {
            try {
              if (b.action === 'keep') {
                services.maintenance!.keepBoth(b.id as string, b.otherId as string, meta);
                return ok({ kept: [b.id, b.otherId] });
              }
              if (b.action === 'archive') {
                const local = memory.store.getById(b.id as string);
                const team = memory.store.getById(b.otherId as string);
                if (!local || !team || local.status !== 'active' || team.status !== 'active'
                  || memory.store.isTeamLinked(local.id) || !memory.store.isTeamLinked(team.id)
                  || !shareMergeContext(local, team)) {
                  throw new RouteError(409, 'CONFLICT', 'Only the local memory in an active team/local pair can be archived');
                }
                return ok(decorate(services.maintenance!.archive('redundant', local.id, meta)));
              }
              const proposal = await services.maintenance!.merge(b.id as string, b.otherId as string, meta);
              if (!proposal) {
                // Drafting raced a concurrent edit/revision — the card is stale.
                throw new RouteError(409, 'CONFLICT', 'merge draft could not bind (a memory moved) — re-open the card');
              }
              return ok(proposal);
            } catch (e) {
              if (e instanceof RouteError) throw e;
              throw new RouteError(409, 'CONFLICT', e instanceof Error ? e.message : 'redundant action failed');
            }
          })();
      }

      if (b.action !== 'keep' && b.action !== 'archive') {
        throw new RouteError(400, 'BAD_REQUEST', "action must be 'keep' or 'archive'");
      }
      return await (() => {
          try {
            const result = b.action === 'keep'
              ? services.maintenance!.renew(b.id as string, meta)
              : services.maintenance!.archive(kind, b.id as string, meta);
            return ok(decorate(result));
          } catch (e) {
            throw new RouteError(409, 'CONFLICT', e instanceof Error ? e.message : 'attention action failed');
          }
        })();
    }

    // POST /api/memories/:id/transfer-preview { targetScope, targetProjectId? }
    // — cross-context transfer judgment (DG3): as_is / rewrite / context_bound,
    // with the adapted form. LLM when available; verbatim as_is otherwise.
    const sanitizeMatch = pathname.match(/^\/api\/memories\/([^/]+)\/sanitize-preview$/);
    if (sanitizeMatch && req.method === 'POST') {
      const id = decodeURIComponent(sanitizeMatch[1]);
      const source = memory.store.getById(id);
      if (!source) throw new RouteError(404, 'NOT_FOUND', `memory not found: ${id}`);
      assertNotTeam(id);
      // Never degrade to the raw text: a failed redaction that LOOKS clean is
      // exactly the accident this instrument exists to prevent (DG1). The
      // client's fallback is manual editing, not a fake proposal.
      if (!services.sanitize) {
        throw new RouteError(503, 'NO_LLM', 'sanitize needs the LLM service and none is configured');
      }
      try {
        const proposal = await services.sanitize.propose({ content: source.content, detail: source.detail });
        memory.logger.event({ type: 'memory.sanitize', id, redactions: proposal.redactions.length });
        return ok(proposal);
      } catch (e) {
        console.warn('[memory] sanitize LLM failed (surfacing, not degrading):', e);
        throw new RouteError(502, 'SANITIZE_FAILED', e instanceof Error ? e.message : 'sanitize failed');
      }
    }

    const previewMatch = pathname.match(/^\/api\/memories\/([^/]+)\/transfer-preview$/);
    if (previewMatch && req.method === 'POST') {
      const id = decodeURIComponent(previewMatch[1]);
      if (!memory.store.getById(id)) throw new RouteError(404, 'NOT_FOUND', `memory not found: ${id}`);
      assertNotTeam(id);
      const b = await readBody(req);
      const source = memory.store.getById(id);
      if (!source) throw new RouteError(404, 'NOT_FOUND', `memory not found: ${id}`);
      if (source.status !== 'active') {
        throw new RouteError(409, 'CONFLICT', 'source memory is no longer active; review Transfer again');
      }
      assertEnum(b.targetScope, MEMORY_SCOPES, 'targetScope');
      const targetScope = b.targetScope as MemoryScope;
      const targetProjectId = typeof b.targetProjectId === 'string' ? b.targetProjectId : undefined;
      const targetSessionId = typeof b.targetSessionId === 'string' ? b.targetSessionId : undefined;
      // The landing judgment needs the target context's existing actives
      // (excluding the source itself when moving within a scope).
      const targetExisting = (
        targetScope === 'personal'
          ? memory.store.list({ scope: 'personal', status: 'active' })
          : targetScope === 'session'
            ? (targetSessionId ? memory.store.list({ scope: 'session', sessionId: targetSessionId, status: 'active' }) : [])
            : targetProjectId
              ? memory.store.list({ scope: 'project', projectId: targetProjectId, status: 'active' })
              : []
      ).filter((m) => m.id !== source.id);
      const target = {
        scope: targetScope,
        projectId: targetProjectId,
        projectTitle: typeof b.targetProjectTitle === 'string' ? b.targetProjectTitle : undefined,
        existing: targetExisting,
      };
      const fallback = {
        verdict: 'as_is',
        sourceVersion: source.version,
        portable: source.content,
        content: source.content,
        detail: source.detail,
        abstractionLevel: source.abstractionLevel,
        noteUiText: { code: 'transferFallback' },
        note: 'Transfer assistant unavailable — the memory would move verbatim; edit below if it needs adapting.',
        landing: { route: 'new' },
      };
      if (!services.transfer) return ok(fallback);
      // Encoder input (Transfer design 2026-08-08): the source context
      // profile — a few representative memories from the source's own shelf —
      // shows what is source-local and must be stripped.
      const profile = (
        source.scope === 'project' && source.projectId
          ? memory.store.list({ scope: 'project', projectId: source.projectId, status: 'active' })
          : source.scope === 'session' && source.sessionId
            ? memory.store.list({ scope: 'session', sessionId: source.sessionId, status: 'active' })
            : []
      )
        .filter((m) => m.id !== source.id)
        .sort((a, b2) => b2.usageCount + b2.reinforcedCount - (a.usageCount + a.reinforcedCount))
        .slice(0, 5);
      try {
        const proposal = await services.transfer.propose(source, target, {
          projectTitle: typeof b.sourceProjectTitle === 'string' ? b.sourceProjectTitle : undefined,
          representative: profile,
        });
        if (proposal.landing.route === 'new') {
          return ok({ ...proposal, sourceVersion: source.version, landing: { route: 'new' } });
        }
        if (proposal.landing.route !== 'reinforces' && proposal.landing.route !== 'conflicts') {
          return ok(fallback);
        }
        const landingTarget = targetExisting.find((item) => item.id === proposal.landing.targetId);
        if (!landingTarget || !Number.isInteger(landingTarget.version) || landingTarget.version < 1) {
          return ok(fallback);
        }
        return ok({
          ...proposal,
          sourceVersion: source.version,
          landing: {
            ...proposal.landing,
            targetVersion: landingTarget.version,
            targetContent: landingTarget.content,
          },
        });
      } catch {
        return ok(fallback);
      }
    }

    // POST /api/memories/:id/transfer — commit a cross-context transfer: a NEW
    // memory in the target context, linked derived_from the source (the source
    // keeps serving its own context unless archiveOriginal).
    const transferMatch = pathname.match(/^\/api\/memories\/([^/]+)\/transfer$/);
    if (transferMatch && req.method === 'POST') {
      const id = decodeURIComponent(transferMatch[1]);
      if (!memory.store.getById(id)) throw new RouteError(404, 'NOT_FOUND', `memory not found: ${id}`);
      assertNotTeam(id);
      const b = await readBody(req);
      memory.expireDue();
      const source = memory.store.getById(id);
      if (!source) throw new RouteError(404, 'NOT_FOUND', `memory not found: ${id}`);
      if (typeof b.sourceVersion !== 'number' || !Number.isInteger(b.sourceVersion) || b.sourceVersion < 1) {
        throw new RouteError(400, 'BAD_REQUEST', 'sourceVersion must be a positive integer');
      }
      if (source.status !== 'active' || source.version !== b.sourceVersion) {
        throw new RouteError(409, 'CONFLICT', 'source memory changed or is no longer active; review Transfer again');
      }
      const surface = controlSurface(b.surface);
      assertEnum(b.targetScope, MEMORY_SCOPES, 'targetScope');
      assertString(b.content, 'content');
      assertEnum(b.abstractionLevel, ABSTRACTION_LEVELS, 'abstractionLevel');
      const targetScope = b.targetScope as MemoryScope;
      // Session landings arrive from the in-flow Transfer card (the decode
      // step may judge a rule as only serving the current conversation).
      // Board-initiated transfers never offer session.
      if (targetScope === 'session' && typeof b.targetSessionId !== 'string') {
        throw new RouteError(400, 'BAD_REQUEST', "targetScope 'session' requires targetSessionId");
      }
      if (targetScope === 'project' && typeof b.targetProjectId !== 'string') {
        throw new RouteError(400, 'BAD_REQUEST', "targetScope 'project' requires targetProjectId");
      }
      if (typeof b.content !== 'string' || !b.content.trim()) {
        throw new RouteError(400, 'BAD_REQUEST', 'content is required');
      }
      // Landing (REDESIGN, paper §4.5): how the transferred form meets the
      // target's EXISTING memories — the capture gate's routing vocabulary,
      // reused. "reinforces" bumps the existing equivalent instead of
      // duplicating it; "conflicts" keeps both, linked and flagged for
      // arbitration; "new"/absent is the plain path.
      const landingRoute = b.landingRoute === undefined ? 'new' : b.landingRoute;
      if (landingRoute !== 'new' && landingRoute !== 'reinforces' && landingRoute !== 'conflicts') {
        throw new RouteError(400, 'BAD_REQUEST', 'landingRoute must be new, reinforces, or conflicts');
      }
      let landingTarget = null;
      if (landingRoute !== 'new') {
        if (typeof b.landingTargetId !== 'string' || !b.landingTargetId) {
          throw new RouteError(400, 'BAD_REQUEST', 'landingTargetId is required for a reviewed landing');
        }
        if (
          typeof b.landingTargetVersion !== 'number'
          || !Number.isInteger(b.landingTargetVersion)
          || b.landingTargetVersion < 1
        ) {
          throw new RouteError(400, 'BAD_REQUEST', 'landingTargetVersion must be a positive integer');
        }
        if (b.landingTargetId === source.id) {
          throw new RouteError(409, 'CONFLICT', 'source memory cannot be its own landing target');
        }
        landingTarget = memory.store.getById(b.landingTargetId);
        if (!landingTarget || landingTarget.status !== 'active' || landingTarget.version !== b.landingTargetVersion) {
          throw new RouteError(409, 'CONFLICT', 'landing target changed or is no longer active; review Transfer again');
        }
        const selectedProjectId = targetScope === 'project' ? b.targetProjectId : undefined;
        const selectedSessionId = targetScope === 'session' ? b.targetSessionId : undefined;
        if (
          landingTarget.scope !== targetScope
          || (landingTarget.projectId ?? undefined) !== selectedProjectId
          || (landingTarget.sessionId ?? undefined) !== selectedSessionId
        ) {
          throw new RouteError(409, 'CONFLICT', 'landing target is outside the selected destination; review Transfer again');
        }
      } else if (b.landingTargetId !== undefined || b.landingTargetVersion !== undefined) {
        throw new RouteError(400, 'BAD_REQUEST', 'new landing cannot include a target');
      }
      const landingBinds = landingRoute !== 'new';

      return await (async () => {

      let archivedOriginal = false;
      const archiveOriginalIfAsked = () => {
        if (b.archiveOriginal === true && memory.store.getById(source.id)?.status === 'active') {
          memory.store.archive(source.id, UI_ACTOR);
          archivedOriginal = true;
        }
      };

      // The preview receipt badges what THIS turn's transfer stage landed —
      // including reinforce-merges, which otherwise leave no visible trace.
      const landingChatId = typeof b.chatId === 'string' ? b.chatId : undefined;

      if (landingRoute === 'reinforces' && landingBinds) {
        // No new item: the target context already knows this — the transfer
        // is a re-observation of the existing memory (evidence it holds
        // across projects), linked for provenance.
        memory.store.recordDerivedReinforce(landingTarget!.id, source.id, UI_ACTOR);
        if (landingChatId) memory.noteTransferLanding(landingChatId, landingTarget!.id);
        archiveOriginalIfAsked();
        memory.syncProjection(source.projectId);
        memory.syncProjection(landingTarget!.projectId);
        memory.logger.event({
          type: 'memory.transfer',

          sourceId: source.id,
          newId: landingTarget!.id,
          fromScope: source.scope,
          targetScope,
          targetProjectId: landingTarget!.projectId,
          verdict: typeof b.verdict === 'string' ? `${b.verdict}+reinforces` : 'reinforces',
          edited: b.edited === true,
          archivedOriginal,
          surface,
        });
        return ok({ ...decorate(memory.store.getById(landingTarget!.id)!), relations: memory.store.getRelations(landingTarget!.id) });
      }

      const created = memory.store.createDerivedMemory(
        {
          content: (b.content as string).trim(),
          detail: typeof b.detail === 'string' && b.detail.trim() ? b.detail : undefined,
          abstractionLevel: (b.abstractionLevel as AbstractionLevel) ?? source.abstractionLevel,
          scope: targetScope,
          type: source.type,
          topic: source.topic,
          sensitive: source.sensitive,
          expiresAt: source.expiresAt,
          projectId: targetScope === 'project' ? (b.targetProjectId as string) : undefined,
          sessionId: targetScope === 'session' ? (b.targetSessionId as string) : undefined,
          provenanceSessionId: source.provenanceSessionId,
          provenanceTurn: source.provenanceTurn,
        },
        source.id,
        UI_ACTOR,
        landingRoute === 'conflicts' && landingBinds
          ? { conflictsWith: landingTarget!.id }
          : undefined,
      );
      baseline(created);
      if (landingChatId) memory.noteTransferLanding(landingChatId, created.id);
      if (landingRoute === 'conflicts' && landingBinds) {
        memory.logger.event({
          type: 'memory.conflict',
          newId: created.id,
          staleId: landingTarget!.id,
        });
      }
      archiveOriginalIfAsked();
      memory.syncProjection(source.projectId);
      memory.syncProjection(created.projectId);
      memory.logger.event({
        type: 'memory.transfer',

        sourceId: source.id,
        newId: created.id,
        fromScope: source.scope,
        targetScope,
        targetProjectId: created.projectId,
        verdict:
          landingRoute === 'conflicts' && landingBinds
            ? typeof b.verdict === 'string'
              ? `${b.verdict}+conflicts`
              : 'conflicts'
            : typeof b.verdict === 'string'
              ? b.verdict
              : undefined,
        edited: b.edited === true,
        archivedOriginal,
        surface,
      });
      // The middle representation rides the transferred item as metadata
      // (Transfer design 2026-08-08: shown on cards, never a standalone item).
      if (typeof b.rule === 'string' && b.rule.trim()) {
        memory.store.setKv(`transfer_rule:${created.id}`, {
          rule: b.rule.trim(),
          ...(typeof b.applicability === 'string' && b.applicability.trim()
            ? { applicability: b.applicability.trim() }
            : {}),
          sourceId: source.id,
        });
      }
      // getById doesn't hydrate relations — attach the links so the client can
      // render provenance (and any conflict) immediately.
      return ok({ ...memory.store.getById(created.id)!, relations: memory.store.getRelations(created.id) }, 201);
        })();
    }

    // POST /api/memories/:id/transfer-decline { contextKey } — "not this one"
    // on the Transfer card: the (source, destination-context) pair is never
    // suggested again. contextKey = the destination projectId (or sessionId
    // for projectless chats).
    const declineMatch = pathname.match(/^\/api\/memories\/([^/]+)\/transfer-decline$/);
    if (declineMatch && req.method === 'POST') {
      const id = decodeURIComponent(declineMatch[1]);
      const source = memory.store.getById(id);
      if (!source) throw new RouteError(404, 'NOT_FOUND', `memory not found: ${id}`);
      const b = await readBody(req);
      const surface = controlSurface(b.surface);
      assertString(b.contextKey, 'contextKey');
      return await (() => {
          memory.store.setKv(`${TRANSFER_DECLINED_PREFIX}${id}:${b.contextKey as string}`, 'declined');
          memory.logger.event({ type: 'memory.transfer_decline',  id, contextKey: b.contextKey as string, surface });
          return ok({ declined: true });
        })();
    }

    // GET /api/memories/md-status — every projection file (personal + each
    // project); the Board's file picker reads this. The files are a generated
    // export of SQLite state — read-only, never ingested.
    if (pathname === '/api/memories/md-status') {
      if (req.method !== 'GET') return fail(405, 'METHOD_NOT_ALLOWED', 'use GET');
      const projectIds = new Set([
        ...memory.store
          .list()
          .map((m) => m.projectId)
          .filter((id): id is string => Boolean(id)),
        ...memory.file.listProjectedProjects(),
      ]);
      return ok({
        files: [
          { scope: 'personal' as const, path: memory.file.personalPath() },
          ...[...projectIds].sort().map((id) => ({
            scope: 'project' as const,
            projectId: id,
            path: memory.file.projectPath(id),
          })),
        ],
      });
    }

    // GET /api/memories/md-file — read-only view of a projection file.
    if (pathname === '/api/memories/md-file') {
      if (req.method !== 'GET') return fail(405, 'METHOD_NOT_ALLOWED', 'use GET');
      const project = url.searchParams.get('project') || undefined;
      try {
        if (project) {
          return ok({ path: memory.file.projectPath(project), content: memory.file.readProjectRaw(project) });
        }
        return ok({ path: memory.file.personalPath(), content: memory.file.readPersonalRaw() });
      } catch (e) {
        throw new RouteError(400, 'BAD_REQUEST', e instanceof Error ? e.message : 'bad project id');
      }
    }

    if (pathname === '/api/memories/md-import/sources' && req.method === 'GET') {
      const projectId = url.searchParams.get('projectId');
      if (!projectId) throw new RouteError(400, 'BAD_REQUEST', 'projectId is required');
      const localPath = services.resolveProjectPath?.(projectId);
      return ok({ sources: localPath ? ['AGENTS.md', 'CLAUDE.md', '.cursorrules'].filter(path => readProjectSource(localPath, path)) : [] });
    }

    // POST /api/memories/md-import { text, scope, projectId? } — ingest an
    // external CLAUDE.md/.cursorrules: every bullet line becomes a candidate.
    if (pathname === '/api/memories/md-import' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.scope !== 'personal' && b.scope !== 'project') {
        throw new RouteError(400, 'BAD_REQUEST', "scope must be 'personal' or 'project'");
      }
      if (b.scope === 'project' && (typeof b.projectId !== 'string' || !b.projectId)) {
        throw new RouteError(400, 'BAD_REQUEST', 'projectId is required for project scope');
      }
      let source: ReturnType<typeof readProjectSource> = null;
      if (b.sourcePath !== undefined) {
        if (b.scope !== 'project' || typeof b.sourcePath !== 'string' || !b.sourcePath) {
          throw new RouteError(400, 'BAD_REQUEST', 'sourcePath requires project scope');
        }
        const localPath = services.resolveProjectPath?.(b.projectId as string);
        source = localPath ? readProjectSource(localPath, b.sourcePath) : null;
        if (!source) throw new RouteError(400, 'BAD_REQUEST', 'sourcePath is unavailable or outside the project');
      }
      const text = source ? source.bytes.toString('utf8') : b.text;
      if (typeof text !== 'string' || !text.trim()) throw new RouteError(400, 'BAD_REQUEST', 'text is required');
      const sessionId = typeof b.sessionId === 'string' ? b.sessionId : undefined;
      const result = memory.db.transaction(() => {
        const imported = memory.importMarkdown(
          text,
          b.scope === 'personal' ? { scope: 'personal' } : { scope: 'project', projectId: b.projectId as string },
          { ...UI_ACTOR, sessionId },
        );
        if (source) for (const id of imported.created) memory.fileDrift.addSource(id, source);
        return imported;
      })();
      for (const id of result.created) {
        const item = memory.store.getById(id);
        if (item) baseline(item);
      }
      return ok(result);
    }

    if (pathname === '/api/memories/evolution-policy') {
      const KV_KEY = 'evolution_policy';
      if (req.method === 'GET') {
        return ok({ mode: memory.store.getKv<{ mode?: string }>(KV_KEY)?.mode === 'auto' ? 'auto' : 'ask' });
      }
      if (req.method === 'PUT') {

        const b = await readBody(req);
        if (b.mode !== 'ask' && b.mode !== 'auto') throw new RouteError(400, 'BAD_REQUEST', "mode must be 'ask' or 'auto'");
        memory.store.setKv(KV_KEY, { mode: b.mode });
        memory.logger.event({ type: 'memory.setting', section: 'evolution_policy', value: { mode: b.mode } });
        return ok({ mode: b.mode });
      }
      return fail(405, 'METHOD_NOT_ALLOWED', 'use GET or PUT');
    }

    // POST /api/memories/:id/restore-candidate — inverse of a non-sensitive
    // soft dismissal, used by the reopened Candidate gate. Authority comes
    // from the server-side discarded row + suppression record; a sensitive
    // dismissal has no row or text left to reconstruct.
    const restoreCandidateMatch = pathname.match(/^\/api\/memories\/([^/]+)\/restore-candidate$/);
    if (restoreCandidateMatch && req.method === 'POST') {
      const id = decodeURIComponent(restoreCandidateMatch[1]);
      const existing = memory.store.getById(id);
      if (!existing) {
        throw new RouteError(410, 'CANDIDATE_NOT_RECOVERABLE', 'This dismissed candidate was permanently removed and cannot be restored.');
      }
      const body = await readBody(req);
      const surface = controlSurface(body.surface);
      const via = surface ?? 'ui';
      const restored = await (() => {
          try {
            return memory.store.restoreDismissedCandidate(id, UI_ACTOR);
          } catch (error) {
            throw new RouteError(409, 'CANDIDATE_NOT_RECOVERABLE', error instanceof Error ? error.message : 'candidate restore failed');
          }
        })();
      memory.logger.event({
        type: 'memory.decision',

        action: 'restore',
        id,
        fromScope: existing.scope,
        toScope: restored.scope,
        via,
      });
      memory.syncProjection(restored.projectId);
      return ok(restored);
    }

    // POST /api/memories/:id/revert-auto — one-click inverse of an
    // auto-applied proposal: back to the review lane; a revision's archived
    // target comes back to life in the same transaction.
    const revertAutoMatch = pathname.match(/^\/api\/memories\/([^/]+)\/revert-auto$/);
    if (revertAutoMatch && req.method === 'POST') {
      const id = decodeURIComponent(revertAutoMatch[1]);
      if (!memory.store.getById(id)) throw new RouteError(404, 'NOT_FOUND', `memory not found: ${id}`);
      const b = await readBody(req);
      const clientSessionId = typeof b.sessionId === 'string' ? b.sessionId : undefined;
      const surface = controlSurface(b.surface);
      const via = surface ?? 'ui';
      const sessionId = clientSessionId;
      const outcome = await (() => {
          try {
            return memory.store.revertAutoAccept(id, { ...UI_ACTOR, sessionId });
          } catch (e) {
            if (e instanceof CandidateDismissalTransitionError) throw e;
            throw new RouteError(400, 'BAD_REQUEST', e instanceof Error ? e.message : 'revert failed');
          }
        })();
      memory.logger.event({ type: 'memory.decision',  sessionId, action: 'revert', id, via });
      memory.syncProjection(outcome.reverted.projectId);
      return ok(outcome);
    }

    // POST /api/memories/ui-monitor — monitoring-act telemetry (board visits,
    // trace expansions, citation hovers…). Pure logging: exempt from the
    // mutation lock so read-only inspections can still be recorded.
    if (pathname === '/api/memories/ui-monitor' && req.method === 'POST') {
      const b = await readBody(req);
      if (typeof b.surface !== 'string' || !b.surface) {
        throw new RouteError(400, 'BAD_REQUEST', 'surface is required');
      }
      const chatId = typeof b.sessionId === 'string' ? b.sessionId : undefined;
      const eventId = typeof b.eventId === 'string' && b.eventId.trim() ? b.eventId.trim() : undefined;
      memory.logger.event({
        type: 'ui.monitor',
        ...(eventId ? { eventId } : {}),
        ...(typeof b.clientTimestamp === 'string' ? { clientTimestamp: b.clientTimestamp } : {}),
        ...(chatId ? { chatId } : {}),
        surface: b.surface,
        interaction: b.interaction === 'open' || b.interaction === 'click' || b.interaction === 'scroll' || b.interaction === 'hover'
          ? b.interaction
          : undefined,
        ids: Array.isArray(b.ids) ? (b.ids as unknown[]).filter((x): x is string => typeof x === 'string') : undefined,
        sessionId: chatId,
      });
      return ok({});
    }

    if (pathname === '/api/memories/surface-exposure' && req.method === 'POST') {
      const b = await readBody(req);
      if (typeof b.surface !== 'string' || !b.surface) {
        throw new RouteError(400, 'BAD_REQUEST', 'surface is required');
      }
      const action = b.action;
      if (action !== 'opened' && action !== 'hidden' && action !== 'visible' && action !== 'closed') {
        throw new RouteError(400, 'BAD_REQUEST', 'action must be opened|hidden|visible|closed');
      }
      const chatId = typeof b.chatId === 'string' && b.chatId ? b.chatId : undefined;
      const payload = (typeof b.payload === 'object' && b.payload !== null && !Array.isArray(b.payload)
        ? b.payload
        : {}) as Record<string, unknown>;
      memory.logger.event({
        type: 'ui.surface_exposure',
        ...(typeof b.eventId === 'string' && b.eventId.trim() ? { eventId: b.eventId.trim() } : {}),
        ...(typeof b.clientTimestamp === 'string' ? { clientTimestamp: b.clientTimestamp } : {}),
        ...(chatId ? { chatId, sessionId: chatId } : {}),
        surface: b.surface,
        action,
        ...(typeof payload.exposureId === 'string' ? { exposureId: payload.exposureId } : {}),
        ...(typeof payload.sequence === 'number' ? { sequence: payload.sequence } : {}),
        ...(payload.initiator === 'user' || payload.initiator === 'system' ? { initiator: payload.initiator } : {}),
        ...(Array.isArray(payload.memoryIds)
          ? { memoryIds: (payload.memoryIds as unknown[]).filter((x): x is string => typeof x === 'string') }
          : {}),
        ...(typeof payload.closeReason === 'string' ? { closeReason: payload.closeReason } : {}),
      });
      return ok({});
    }

    const correctionMatch = pathname.match(/^\/api\/memories\/([^/]+)\/trace-correction$/);
    if (correctionMatch && req.method === 'POST') {
      const id = decodeURIComponent(correctionMatch[1]);
      const body = await readBody(req);
      if (typeof body.sessionId !== 'string' || !body.sessionId || typeof body.turn !== 'number' || !Number.isInteger(body.turn) || body.turn < 1
        || !(body.label === null || (typeof body.label === 'string' && ['operational', 'injected_without_effect', 'violated', 'not_applicable'].includes(body.label)))
        || (body.note !== undefined && typeof body.note !== 'string')) {
        throw new RouteError(400, 'BAD_REQUEST', 'Invalid audit correction');
      }
      if (!services.traceCorrection) throw new RouteError(503, 'NOT_AVAILABLE', 'Audit correction is unavailable');
      if (!services.traceCorrection.hasChat(body.sessionId)) throw new RouteError(409, 'CONFLICT', 'No audit verdict exists for this memory and turn');
      const label = body.label as MemoryTraceLabel | null;
      const result = memory.store.recordTraceCorrection(id, { sessionId: body.sessionId, turn: body.turn, label, note: body.note as string | undefined, cited: services.traceCorrection.cited?.(body.sessionId, body.turn, id) }, { enqueueTranscript: true });
      if (result.changed) memory.logger.event({ type: 'memory.trace_correction', sessionId: body.sessionId, turn: body.turn, id, auditLabel: result.auditLabel, userLabel: label });
      try {
        await flushTraceCorrections(memory, services.traceCorrection);
      } catch {
        return ok({ ...result, label, transcriptPending: true }, 202);
      }
      return ok({ ...result, label, transcriptPending: false });
    }

    const acknowledgeMatch = pathname.match(/^\/api\/memories\/([^/]+)\/file-refs\/acknowledge$/);
    if (acknowledgeMatch && req.method === 'POST') {
      const id = decodeURIComponent(acknowledgeMatch[1]!);
      const item = memory.store.getById(id);
      if (!item) throw new RouteError(404, 'NOT_FOUND', `memory not found: ${id}`);
      if (item.status !== 'active' && item.status !== 'candidate') throw new RouteError(409, 'CONFLICT', 'memory is not active or a candidate');
      const localPath = item.projectId ? services.resolveProjectPath?.(item.projectId) : undefined;
      if (localPath && item.projectId) {
        memory.team.queueNotice(item.projectId, memory.team.syncProject(item.projectId, localPath));
        memory.expireDue();
        memory.fileDrift.syncProject(item.projectId, localPath);
      }
      const synced = memory.store.getById(id)!;
      if (synced.status !== 'active' && synced.status !== 'candidate') throw new RouteError(409, 'CONFLICT', 'memory is not active or a candidate');
      memory.fileDrift.acknowledge(id, UI_ACTOR);
      return ok(decorate(synced));
    }

    // Item: /api/memories/:id
    const idMatch = pathname.match(/^\/api\/memories\/([^/]+)$/);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1]);
      if (req.method === 'GET') {
        const item = memory.store.getById(id);
        if (!item) throw new RouteError(404, 'NOT_FOUND', `memory not found: ${id}`);
        return ok(decorate(item));
      }
      if (req.method === 'PATCH') {
        // Read the request before inspecting status so the discarded guard and
        // the synchronous store update share one current-state critical path.
        const rawPatch = await readBody(req);
        const existing = memory.store.getById(id);
        if (!existing) throw new RouteError(404, 'NOT_FOUND', `memory not found: ${id}`);
        guardMemoryReview(req, existing);
        // Surface is useful telemetry, but it is client-controlled. During the
        // blocking opening Board the durable receipt remains the authority, so
        // F12 cannot claim chat_gate and raw-accept a sensitive draft.
        const requestedSurface = controlSurface(rawPatch.surface, true);
        const blockingBoardReview = requestedSurface === 'board';
        const via = blockingBoardReview ? 'board' : requestedSurface ?? 'ui';
        const { surface: _surface, operationId: _operationId, ...patch } = rawPatch;
        if (memory.store.isTeamLinked(id)) {
          const protectedFields = ['content', 'detail', 'scope', 'projectId', 'sessionId', 'type', 'topic', 'expiresAt', 'sensitive', 'abstractionLevel'] as const;
          if (protectedFields.some(field => patch[field] !== undefined && (patch[field] ?? null) !== (existing[field] ?? null))) assertNotTeam(id);
        }
        if ((requestedSurface === 'chat_citation' || requestedSurface === 'chat_audit')
          && (Object.keys(patch).some(key => key !== 'status')
            || !(['active', 'archived'].includes(existing.status) && (patch.status === 'active' || patch.status === 'archived')))) {
          throw new RouteError(400, 'BAD_REQUEST', 'This surface only supports archiving and restoring memories');
        }
        if (patch.expiresAt !== undefined) patch.expiresAt = normalizeExpiry(patch.expiresAt);
        const effectiveExpiry = patch.expiresAt === undefined ? existing.expiresAt : patch.expiresAt;
        if (patch.status === 'active' && effectiveExpiry && Date.parse(effectiveExpiry as string) <= Date.now()) {
          throw new RouteError(400, 'BAD_REQUEST', 'Expiry must be a future date');
        }
        assertEnum(patch.scope, MEMORY_SCOPES, 'scope');
        assertEnum(patch.type, MEMORY_TYPES, 'type');
        assertEnum(patch.status, MEMORY_STATUSES, 'status');
        assertEnum(patch.abstractionLevel, ABSTRACTION_LEVELS, 'abstractionLevel');
        assertString(patch.content, 'content');
        assertString(patch.detail, 'detail');
        assertString(patch.projectId, 'projectId');
        assertString(patch.sessionId, 'sessionId');
        assertString(patch.topic, 'topic');
        assertNumber(patch.provenanceTurn, 'provenanceTurn');
        const nextScope = (patch.scope as MemoryScope) ?? existing.scope;
        const nextProjectId = (patch.projectId as string) ?? existing.projectId;
        if (nextScope === 'project' && !nextProjectId) {
          throw new RouteError(400, 'BAD_REQUEST', "scope 'project' requires projectId");
        }
        const nextSessionId = (patch.sessionId as string) ?? existing.sessionId;
        if (nextScope === 'session' && !nextSessionId) {
          throw new RouteError(400, 'BAD_REQUEST', "scope 'session' requires sessionId");
        }
        if (existing.status === 'candidate' && existing.sensitive && blockingBoardReview) {
          if (patch.sensitive !== undefined && patch.sensitive !== true) {
            throw new RouteError(
              409,
              'SENSITIVE_REVIEW_REQUIRED',
              'A sensitive Board candidate cannot be re-labelled to bypass review; edit, sanitize, or dismiss it.',
            );
          }
          const touchesReviewedDraft = Object.prototype.hasOwnProperty.call(patch, 'content')
            || Object.prototype.hasOwnProperty.call(patch, 'detail');
          if ((touchesReviewedDraft || patch.status !== undefined) && patch.status !== 'active') {
            throw new RouteError(
              409,
              'SENSITIVE_REVIEW_REQUIRED',
              'A sensitive Board candidate cannot be saved in stages. Submit reviewed Content, explicit Detail, and Accept in one action, or dismiss it.',
            );
          }
          if (patch.status === 'active') {
            const reviewedContent = typeof patch.content === 'string' ? patch.content.trim() : '';
            const hasExplicitDetail = Object.prototype.hasOwnProperty.call(patch, 'detail') && typeof patch.detail === 'string';
            const reviewedDetail = hasExplicitDetail ? (patch.detail as string).trim() : '';
            const contentChanged = reviewedContent !== existing.content.trim();
            if (!reviewedContent || !hasExplicitDetail || !contentChanged) {
              throw new RouteError(
                409,
                'SENSITIVE_REVIEW_REQUIRED',
                'Edit or prepare a sanitized version, then accept that reviewed content in the same action.',
              );
            }
            // Persist only normalized reviewed text. replaceCandidateDraft
            // erases the sensitive predecessor from the item event history.
            patch.content = reviewedContent;
            patch.detail = reviewedDetail;
          }
        }
        const accepted = existing.status === 'candidate' && (patch.status as string) === 'active';
        const controlAction = accepted ? 'accept' : existing.status === 'active' && patch.status === 'archived' ? 'archive'
          : existing.status === 'archived' && patch.status === 'active' ? 'restore' : nextScope !== existing.scope ? 'rescope' : 'edit';
        // Accepting a REVISION candidate replaces its target(s): activation
        // and the archival(s) commit in ONE transaction (a mid-way failure
        // must never leave both memories active with the candidate spent).
        // A MERGE proposal revises two originals and archives both.
        let updated!: MemoryItem;
        let replaced: MemoryItem[] = [];
        await (() => {
            if (existing.status === 'candidate') {
              if (accepted && existing.sensitive && blockingBoardReview) {
                const outcome = memory.store.acceptReviewedSensitiveCandidate(
                  id,
                  patch as Partial<MemoryItem> & { content: string; detail: string },
                  UI_ACTOR,
                );
                updated = outcome.updated;
                replaced = outcome.replaced;
              } else {
                const { status: nextStatus, ...draftPatch } = patch;
                if (accepted) {
                  const outcome = memory.store.acceptRevision(id, UI_ACTOR, draftPatch as Partial<MemoryItem>);
                  updated = outcome.updated;
                  replaced = outcome.replaced;
                } else {
                  updated = Object.keys(draftPatch).length > 0
                    ? memory.store.replaceCandidateDraft(id, draftPatch as Partial<MemoryItem>, UI_ACTOR)
                    : existing;
                  if (nextStatus !== undefined) {
                    updated = memory.store.update(id, { status: nextStatus as MemoryStatus }, UI_ACTOR);
                  }
                }
              }
            } else {
              updated = memory.store.update(id, patch as Partial<MemoryItem>, UI_ACTOR);
            }
          })();
        baseline(updated);
        // Decisions log BEFORE the projections they trigger — syncProjection
        // may ingest a dirty file and emit derived memory.propose events, and
        // the log's order must reflect causality (decision unblocks derived).
        for (const r of replaced) {
          memory.logger.event({
            type: 'memory.decision',

            action: 'archive',
            id: r.id,
            fromScope: r.scope,
            via: 'revision_accept',
          });
        }
        memory.logger.event({
          type: 'memory.decision',

          action: controlAction,
          id,
          fromScope: existing.scope,
          toScope: updated.scope,
          via,
        });
        for (const r of replaced) memory.syncProjection(r.projectId);
        memory.syncProjection(existing.projectId);
        if (updated.projectId !== existing.projectId) memory.syncProjection(updated.projectId);
        return ok(replaced.length > 0 ? { ...decorate(updated), replacedId: replaced[0]!.id } : decorate(updated));
      }
      if (req.method === 'DELETE') {
        const existing = memory.store.getById(id);
        if (!existing) throw new RouteError(404, 'NOT_FOUND', `memory not found: ${id}`);
        guardMemoryReview(req, existing);
        const surface = controlSurface(url.searchParams.get('surface') ?? undefined);
        const via = surface ?? 'ui';
        const action = existing.status === 'candidate' ? 'dismiss' : 'archive';
        await (() => {
            if (existing.status === 'candidate') {
              // The store owns the privacy decision: a durable sensitive tombstone
              // still requires hard erasure even if a legacy row was relabelled.
              // Ordinary candidates remain soft-dismissed so the gate can learn
              // from them (self-evolution M1).
              memory.store.dismissCandidateByPolicy(id, UI_ACTOR);
            } else {
              memory.store.archive(id, UI_ACTOR);
            }
          })();
        memory.logger.event({
          type: 'memory.decision',

          action,
          id,
          fromScope: existing.scope,
          via,
        });
        // Candidates are projected too (Pending review section) — a dismissed
        // one must leave the file now, not at the next unrelated mutation.
        // After the decision event: projection may emit derived events.
        memory.syncProjection(existing.projectId);
        return ok({ id });
      }
      return fail(405, 'METHOD_NOT_ALLOWED', 'use GET, PATCH or DELETE');
    }

    return fail(404, 'NOT_FOUND', `unknown memory route: ${pathname}`);
  } catch (e) {
    if (e instanceof RouteError) return fail(e.status, e.code, e.message);
    if (e instanceof CandidateDismissalTransitionError) return fail(409, e.code, e.message);
    if (e instanceof RevisionConflictError) return fail(409, e.code, e.message);
    if (e instanceof TraceCorrectionError) return fail(e.status, 'BAD_REQUEST', e.message);
    console.error('[memory] route error', e);
    return fail(500, 'INTERNAL_ERROR', 'Internal server error');
  }
}
