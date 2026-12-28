import {
  encodeExecutionContextRef,
  type ContextPromptDeliveryState,
  type ExecutionContextRef,
} from "../executor/context-ref.js";
import type { RunEvent } from "../executor/provider.js";
import type { AgentLogger } from "../observability/agent-log.js";
import type {
  ContextResourcesSnapshot,
  InstructionTier,
} from "../prompt/index.js";
import type { BoundFeatureContext, ContextBoundSource } from "./contracts.js";
import type { TrackBackground } from "./host-ports.js";
import {
  createPromptDeliveryOfferLedger,
  type PromptDeliveryChannel,
  type PromptDeliveryRunOutcome,
} from "./prompt-delivery-ledger.js";
import { createPromptDeliveryPersistenceStore } from "./prompt-delivery-store.js";

/**
 * Latest connected app and web search resources per Agent, populated by
 * activation reads (all Context kinds) and `prepareNextRun` reads for ordinary
 * Meta and `alter_ego` Contexts (`alter_ego` refreshes the tracker without
 * Skill-digest Runtime replacement; `document` Contexts do not render
 * `<context-resources>`).
 */
export interface ContextResourcesTracker {
  record(agentId: string, snapshot: ContextResourcesSnapshot): void;
  latest(agentId: string): ContextResourcesSnapshot | undefined;
  setInstructionTier(contextKey: string, tier: InstructionTier): void;
  instructionTier(contextKey: string): InstructionTier | undefined;
}

export function createContextResourcesTracker(): ContextResourcesTracker {
  const latest = new Map<string, ContextResourcesSnapshot>();
  const tiers = new Map<string, InstructionTier>();
  return {
    record(agentId, snapshot) {
      latest.set(
        agentId,
        Object.freeze({
          connectedApps: snapshot.connectedApps,
          connectedAppKeys: Object.freeze([...snapshot.connectedAppKeys]),
          connectableAppKeys: Object.freeze([...snapshot.connectableAppKeys]),
          webSearchKeyBackends: Object.freeze([
            ...snapshot.webSearchKeyBackends,
          ]),
        }),
      );
    },
    latest: (agentId) => latest.get(agentId),
    setInstructionTier: (contextKey, tier) => void tiers.set(contextKey, tier),
    instructionTier: (contextKey) => tiers.get(contextKey),
  };
}

export interface PromptDeliveryCoordinatorOptions {
  readonly readSessionRevision?: (
    ref: Readonly<ExecutionContextRef>,
  ) => string | undefined;
  readonly persistState?: (
    ref: Readonly<ExecutionContextRef>,
    state: ContextPromptDeliveryState | undefined,
    expectedSessionRevision?: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  /**
   * Invoked immediately whenever compaction or an ambiguous Run failure
   * invalidates previously confirmed watermarks, before HTTP persistence
   * completes, so local Context caches drop stale hashes at once.
   */
  readonly onInvalidated?: (
    ref: Readonly<ExecutionContextRef>,
    state: ContextPromptDeliveryState | undefined,
  ) => void;
  /**
   * Invoked only when a completed persist still matches the active generation
   * and latest queued sequence, preventing a stale pre-clear write from
   * resurrecting watermarks in local caches.
   */
  readonly onPersisted?: (
    ref: Readonly<ExecutionContextRef>,
    state: ContextPromptDeliveryState | undefined,
  ) => void;
  readonly logger?: AgentLogger;
}

export interface PromptDeliveryContextSlot {
  attachTrackBackground(trackBackground: TrackBackground | undefined): void;
  /**
   * Claims the single lifecycle `ContextBoundSource` for this Context slot;
   * subsequent features sharing the slot receive `undefined` so `stop()` and
   * `flush()` run once per Context.
   */
  bindLifecycleSource(): ContextBoundSource | undefined;
  readonly heldUserMemorySha256: string | undefined;
  readonly userMemoryResendRequired: boolean;
  offeredUserMemorySha256(runId?: string): string | undefined;
  isUserMemoryOfferedUncertain(runId?: string): boolean;
  readonly heldContextResourcesSha256: string | undefined;
  readonly contextResourcesResendRequired: boolean;
  offeredContextResourcesSha256(runId?: string): string | undefined;
  isContextResourcesOfferedUncertain(runId?: string): boolean;
  decideUserMemory(
    runId: string | undefined,
    messageId: string,
    compute: () => { readonly text: string; readonly sha256: string } | null,
  ): string | null;
  decideContextResources(
    runId: string | undefined,
    messageId: string,
    compute: () => { readonly text: string; readonly sha256: string } | null,
  ): string | null;
  discardRunInputs(runId: string, messageIds: readonly string[]): void;
  markRunInputsUncertain(runId: string, messageIds: readonly string[]): void;
  finishUserMemoryRun(runId: string, succeeded: boolean): void;
  finishContextResourcesRun(runId: string, succeeded: boolean): void;
  observeRunEvent(event: RunEvent): void;
  prepareForCompaction(signal?: AbortSignal): Promise<void>;
  onCompactionCompleted(): void;
  onSessionCleared(): void;
  flush(): Promise<void>;
}

/**
 * Coordinates per-Context SHA-256 prompt delivery watermarks across features so
 * `<user-memory>` and `<context-resources>` share one serialized persistence
 * queue, coalesce terminal updates into one write, retain unpersisted
 * invalidations across teardown/rebind during transient outages, and reset
 * atomically on compaction or session clear without overwriting each other's
 * fields.
 */
export interface PromptDeliveryCoordinator {
  forContext(context: BoundFeatureContext): PromptDeliveryContextSlot;
}

interface PendingInvalidationEntry {
  readonly clearAll: boolean;
  readonly userMemoryResendRequired: boolean;
  readonly contextResourcesResendRequired: boolean;
  readonly version: number;
  readonly expectedSessionRevision?: string;
}

interface PendingInvalidationPatch {
  readonly clearAll?: boolean;
  readonly userMemoryResendRequired?: boolean;
  readonly contextResourcesResendRequired?: boolean;
  readonly expectedSessionRevision?: string;
}

interface PendingInvalidationRegistry {
  nextVersion(): number;
  get(contextKey: string): PendingInvalidationEntry | undefined;
  has(contextKey: string): boolean;
  merge(contextKey: string, patch: PendingInvalidationPatch): number;
  delete(contextKey: string): void;
  deleteIfNotNewer(contextKey: string, version: number): void;
}

function isObsoletePendingInvalidation(
  currentSessionRevision: string | undefined,
  capturedSessionRevision: string | undefined,
): boolean {
  if (
    currentSessionRevision === undefined ||
    capturedSessionRevision === undefined ||
    capturedSessionRevision === "0"
  ) {
    return false;
  }
  if (currentSessionRevision === "0") {
    return true;
  }
  try {
    return BigInt(currentSessionRevision) < BigInt(capturedSessionRevision);
  } catch {
    return false;
  }
}

function createPendingInvalidationRegistry(): PendingInvalidationRegistry {
  const entries = new Map<string, PendingInvalidationEntry>();
  let versionCounter = 0;
  return {
    nextVersion: () => ++versionCounter,
    get: (contextKey) => entries.get(contextKey),
    has: (contextKey) => entries.has(contextKey),
    merge(contextKey, patch) {
      const version = ++versionCounter;
      const existing = entries.get(contextKey);
      const effectiveRevision =
        patch.expectedSessionRevision ?? existing?.expectedSessionRevision;
      const clearAll =
        patch.clearAll === true ? true : (existing?.clearAll ?? false);
      const userMemoryResendRequired =
        patch.clearAll === true
          ? false
          : (existing?.userMemoryResendRequired ?? false) ||
            patch.userMemoryResendRequired === true;
      const contextResourcesResendRequired =
        patch.clearAll === true
          ? false
          : (existing?.contextResourcesResendRequired ?? false) ||
            patch.contextResourcesResendRequired === true;
      entries.set(contextKey, {
        clearAll,
        userMemoryResendRequired,
        contextResourcesResendRequired,
        version,
        ...(effectiveRevision !== undefined
          ? { expectedSessionRevision: effectiveRevision }
          : {}),
      });
      return version;
    },
    delete(contextKey) {
      entries.delete(contextKey);
    },
    deleteIfNotNewer(contextKey, version) {
      const current = entries.get(contextKey);
      if (current && current.version <= version) {
        entries.delete(contextKey);
      }
    },
  };
}

interface HydratedSlotState {
  heldUserMemorySha256: string | undefined;
  heldContextResourcesSha256: string | undefined;
  userMemoryResendRequired: boolean;
  contextResourcesResendRequired: boolean;
  slotVersion: number;
  readonly hasPendingInvalidation: boolean;
}

function hydrateSlotState(
  contextKey: string,
  persistedState: ContextPromptDeliveryState | undefined,
  currentSessionRevision: string | undefined,
  pendingInvalidations: PendingInvalidationRegistry,
): HydratedSlotState {
  let pendingInvalidation = pendingInvalidations.get(contextKey);
  if (
    pendingInvalidation !== undefined &&
    isObsoletePendingInvalidation(
      currentSessionRevision,
      pendingInvalidation.expectedSessionRevision,
    )
  ) {
    // Session was cleared externally while unbound; drop the obsolete
    // invalidation instead of stamping stale state onto the fresh session.
    pendingInvalidations.delete(contextKey);
    pendingInvalidation = undefined;
  }
  const baseState = pendingInvalidation?.clearAll ? undefined : persistedState;
  const userMemoryResendRequired =
    pendingInvalidation?.userMemoryResendRequired === true ||
    baseState?.userMemoryResendRequired === true;
  const contextResourcesResendRequired =
    pendingInvalidation?.contextResourcesResendRequired === true ||
    baseState?.contextResourcesResendRequired === true;
  return {
    heldUserMemorySha256: userMemoryResendRequired
      ? undefined
      : baseState?.userMemorySha256,
    heldContextResourcesSha256: contextResourcesResendRequired
      ? undefined
      : baseState?.contextResourcesSha256,
    userMemoryResendRequired,
    contextResourcesResendRequired,
    slotVersion: pendingInvalidation?.version ?? 0,
    hasPendingInvalidation: pendingInvalidation !== undefined,
  };
}

function buildPromptDeliverySnapshot(
  slotState: Pick<
    HydratedSlotState,
    | "heldUserMemorySha256"
    | "heldContextResourcesSha256"
    | "userMemoryResendRequired"
    | "contextResourcesResendRequired"
  >,
): ContextPromptDeliveryState | undefined {
  if (
    slotState.heldUserMemorySha256 === undefined &&
    slotState.heldContextResourcesSha256 === undefined &&
    !slotState.userMemoryResendRequired &&
    !slotState.contextResourcesResendRequired
  ) {
    return undefined;
  }
  return {
    ...(slotState.heldUserMemorySha256 !== undefined
      ? { userMemorySha256: slotState.heldUserMemorySha256 }
      : {}),
    ...(slotState.heldContextResourcesSha256 !== undefined
      ? { contextResourcesSha256: slotState.heldContextResourcesSha256 }
      : {}),
    ...(slotState.userMemoryResendRequired
      ? { userMemoryResendRequired: true }
      : {}),
    ...(slotState.contextResourcesResendRequired
      ? { contextResourcesResendRequired: true }
      : {}),
  };
}

function applyUncertainCompaction(
  slotState: HydratedSlotState,
): PendingInvalidationPatch | null {
  const affectUserMemory =
    slotState.heldUserMemorySha256 !== undefined ||
    slotState.userMemoryResendRequired;
  const affectContextResources =
    slotState.heldContextResourcesSha256 !== undefined ||
    slotState.contextResourcesResendRequired;
  const changedUserMemory = slotState.heldUserMemorySha256 !== undefined;
  const changedContextResources =
    slotState.heldContextResourcesSha256 !== undefined;
  if (!changedUserMemory && !changedContextResources) return null;
  if (changedUserMemory) {
    slotState.heldUserMemorySha256 = undefined;
    slotState.userMemoryResendRequired = true;
  }
  if (changedContextResources) {
    slotState.heldContextResourcesSha256 = undefined;
    slotState.contextResourcesResendRequired = true;
  }
  return {
    ...(affectUserMemory ? { userMemoryResendRequired: true } : {}),
    ...(affectContextResources ? { contextResourcesResendRequired: true } : {}),
  };
}

function applyChannelRunOutcome(
  slotState: HydratedSlotState,
  channel: PromptDeliveryChannel,
  result: PromptDeliveryRunOutcome,
): {
  readonly patch: PendingInvalidationPatch;
  readonly notifyInvalidated: boolean;
} | null {
  const isMemory = channel === "userMemory";
  const held = isMemory
    ? slotState.heldUserMemorySha256
    : slotState.heldContextResourcesSha256;
  const resendRequired = isMemory
    ? slotState.userMemoryResendRequired
    : slotState.contextResourcesResendRequired;
  const setChannel = (
    nextHeld: string | undefined,
    nextResend: boolean,
  ): void => {
    if (isMemory) {
      slotState.heldUserMemorySha256 = nextHeld;
      slotState.userMemoryResendRequired = nextResend;
    } else {
      slotState.heldContextResourcesSha256 = nextHeld;
      slotState.contextResourcesResendRequired = nextResend;
    }
  };
  const patch: PendingInvalidationPatch = isMemory
    ? { userMemoryResendRequired: true }
    : { contextResourcesResendRequired: true };

  if (result.outcome === "promoted") {
    if (result.sha256 === held && !resendRequired) return null;
    setChannel(result.sha256, false);
    return { patch, notifyInvalidated: false };
  }
  if (
    result.outcome === "ambiguous" &&
    (held !== undefined || !resendRequired)
  ) {
    setChannel(undefined, true);
    return { patch, notifyInvalidated: true };
  }
  return null;
}

function createPromptDeliveryContextSlot(
  context: BoundFeatureContext,
  options: PromptDeliveryCoordinatorOptions,
  pendingInvalidations: PendingInvalidationRegistry,
): PromptDeliveryContextSlot {
  const contextKey = encodeExecutionContextRef(context.ref);
  const currentSessionRevision = options.readSessionRevision?.(context.ref);
  const slotState = hydrateSlotState(
    contextKey,
    context.promptDeliveryState,
    currentSessionRevision,
    pendingInvalidations,
  );
  const ledger = createPromptDeliveryOfferLedger();
  const compactionActivityIds = new Set<string>();
  let lifecycleBound = false;
  let activePrepareCompaction: Promise<void> | null = null;

  const currentSnapshot = (): ContextPromptDeliveryState | undefined =>
    buildPromptDeliverySnapshot(slotState);

  const store = createPromptDeliveryPersistenceStore({
    ref: context.ref,
    readSnapshot: () => ({
      state: currentSnapshot(),
      version: slotState.slotVersion,
    }),
    ...(options.readSessionRevision
      ? { readSessionRevision: options.readSessionRevision }
      : {}),
    ...(options.persistState ? { persistState: options.persistState } : {}),
    onPersisted: (ref, persistedState, persistedVersion) => {
      pendingInvalidations.deleteIfNotNewer(contextKey, persistedVersion);
      if (persistedVersion === slotState.slotVersion) {
        options.onPersisted?.(ref, persistedState);
      }
    },
    onPersistenceAbandoned: (_ref, abandonedVersion) => {
      pendingInvalidations.deleteIfNotNewer(contextKey, abandonedVersion);
    },
    ...(options.logger ? { logger: options.logger } : {}),
  });

  const canPersist = (): boolean =>
    Boolean(options.persistState) && !store.isUnsupported();

  const commitInvalidation = (
    patch: PendingInvalidationPatch,
    notifyInvalidated: boolean,
  ): void => {
    if (canPersist()) {
      const liveRevision = options.readSessionRevision?.(context.ref);
      slotState.slotVersion = pendingInvalidations.merge(contextKey, {
        ...patch,
        ...(liveRevision !== undefined
          ? { expectedSessionRevision: liveRevision }
          : {}),
      });
      if (notifyInvalidated) {
        options.onInvalidated?.(context.ref, currentSnapshot());
      }
      store.schedule(
        pendingInvalidations.get(contextKey)?.expectedSessionRevision,
      );
      return;
    }
    slotState.slotVersion = pendingInvalidations.nextVersion();
    if (patch.clearAll) pendingInvalidations.delete(contextKey);
    if (notifyInvalidated) {
      options.onInvalidated?.(context.ref, currentSnapshot());
    }
  };

  if (slotState.hasPendingInvalidation) {
    slotState.slotVersion = pendingInvalidations.merge(contextKey, {
      ...(currentSessionRevision !== undefined
        ? { expectedSessionRevision: currentSessionRevision }
        : {}),
    });
    options.onInvalidated?.(context.ref, currentSnapshot());
    store.schedule(
      pendingInvalidations.get(contextKey)?.expectedSessionRevision,
    );
  }

  const clearForCompaction = (preserveActiveOffers: boolean): void => {
    const needsPersist =
      currentSnapshot() !== undefined ||
      store.hasPendingWork() ||
      pendingInvalidations.has(contextKey);
    slotState.heldUserMemorySha256 = undefined;
    slotState.heldContextResourcesSha256 = undefined;
    slotState.userMemoryResendRequired = false;
    slotState.contextResourcesResendRequired = false;
    if (preserveActiveOffers) ledger.markCompacted();
    else ledger.clear();
    if (needsPersist) commitInvalidation({ clearAll: true }, true);
    else slotState.slotVersion = pendingInvalidations.nextVersion();
  };

  const escalateUncertainCompaction = (): void => {
    ledger.markUncertain();
    const patch = applyUncertainCompaction(slotState);
    if (patch) commitInvalidation(patch, true);
  };

  const finishChannelRun = (
    channel: PromptDeliveryChannel,
    runId: string,
    succeeded: boolean,
  ): void => {
    if (compactionActivityIds.size > 0 && (succeeded || ledger.hasRun(runId))) {
      compactionActivityIds.clear();
      escalateUncertainCompaction();
    }
    const transition = applyChannelRunOutcome(
      slotState,
      channel,
      ledger.finishRun(channel, runId, succeeded),
    );
    if (transition) {
      commitInvalidation(transition.patch, transition.notifyInvalidated);
    }
  };

  const prepareForCompaction = (signal?: AbortSignal): Promise<void> => {
    if (activePrepareCompaction) return activePrepareCompaction;
    const needsConfirm =
      slotState.heldUserMemorySha256 !== undefined ||
      slotState.heldContextResourcesSha256 !== undefined ||
      store.hasPendingWork() ||
      pendingInvalidations.has(contextKey);
    if (!needsConfirm) return Promise.resolve();
    const markUserMemoryResend =
      slotState.heldUserMemorySha256 !== undefined ||
      slotState.userMemoryResendRequired;
    const markContextResourcesResend =
      slotState.heldContextResourcesSha256 !== undefined ||
      slotState.contextResourcesResendRequired;
    const preCompactState = buildPromptDeliverySnapshot({
      heldUserMemorySha256: undefined,
      heldContextResourcesSha256: undefined,
      userMemoryResendRequired: markUserMemoryResend,
      contextResourcesResendRequired: markContextResourcesResend,
    });
    const startSlotVersion = slotState.slotVersion;
    const pending = (async () => {
      await store.confirmState(preCompactState, startSlotVersion, signal);
      if (slotState.slotVersion !== startSlotVersion) return;
      slotState.heldUserMemorySha256 = undefined;
      slotState.heldContextResourcesSha256 = undefined;
      slotState.userMemoryResendRequired = markUserMemoryResend;
      slotState.contextResourcesResendRequired = markContextResourcesResend;
      ledger.clear();
      slotState.slotVersion = pendingInvalidations.nextVersion();
      pendingInvalidations.deleteIfNotNewer(contextKey, slotState.slotVersion);
      options.onInvalidated?.(context.ref, currentSnapshot());
    })().finally(() => {
      if (activePrepareCompaction === pending) activePrepareCompaction = null;
    });
    activePrepareCompaction = pending;
    return pending;
  };

  return {
    attachTrackBackground: store.attachTrackBackground,
    bindLifecycleSource() {
      if (lifecycleBound) return undefined;
      lifecycleBound = true;
      return { stop: () => store.flush(), flush: () => store.flush() };
    },
    get heldUserMemorySha256() {
      return slotState.heldUserMemorySha256;
    },
    get userMemoryResendRequired() {
      return slotState.userMemoryResendRequired;
    },
    offeredUserMemorySha256: (runId) => ledger.offered("userMemory", runId),
    isUserMemoryOfferedUncertain: (runId) =>
      ledger.isOfferedUncertain("userMemory", runId),
    get heldContextResourcesSha256() {
      return slotState.heldContextResourcesSha256;
    },
    get contextResourcesResendRequired() {
      return slotState.contextResourcesResendRequired;
    },
    offeredContextResourcesSha256: (runId) =>
      ledger.offered("contextResources", runId),
    isContextResourcesOfferedUncertain: (runId) =>
      ledger.isOfferedUncertain("contextResources", runId),
    decideUserMemory: (runId, messageId, compute) =>
      ledger.decide("userMemory", runId, messageId, compute),
    decideContextResources: (runId, messageId, compute) =>
      ledger.decide("contextResources", runId, messageId, compute),
    discardRunInputs: ledger.discardRunInputs,
    markRunInputsUncertain: ledger.markRunInputsUncertain,
    finishUserMemoryRun: (runId, succeeded) =>
      finishChannelRun("userMemory", runId, succeeded),
    finishContextResourcesRun: (runId, succeeded) =>
      finishChannelRun("contextResources", runId, succeeded),
    observeRunEvent(event) {
      if (
        event.type === "activity.started" &&
        event.kind === "recovery" &&
        event.title === "context_compaction"
      ) {
        compactionActivityIds.add(event.activityId);
        return;
      }
      if (
        event.type === "activity.finished" &&
        compactionActivityIds.delete(event.activityId)
      ) {
        if (event.outcome === "succeeded") {
          clearForCompaction(true);
        } else if (event.outcome === "canceled") {
          escalateUncertainCompaction();
        }
      }
    },
    prepareForCompaction,
    onCompactionCompleted: () => clearForCompaction(false),
    onSessionCleared() {
      // ClearAgentRuntimeSession already cleared prompt_delivery_state = NULL
      // atomically in TeamHub; bump generation to discard any in-flight write
      // without issuing another request.
      store.resetGeneration();
      slotState.heldUserMemorySha256 = undefined;
      slotState.heldContextResourcesSha256 = undefined;
      slotState.userMemoryResendRequired = false;
      slotState.contextResourcesResendRequired = false;
      ledger.clear();
      compactionActivityIds.clear();
      slotState.slotVersion = pendingInvalidations.nextVersion();
      pendingInvalidations.delete(contextKey);
      options.onInvalidated?.(context.ref, undefined);
    },
    flush: store.flush,
  };
}

export function createPromptDeliveryCoordinator(
  options: PromptDeliveryCoordinatorOptions = {},
): PromptDeliveryCoordinator {
  const slots = new WeakMap<AbortSignal, PromptDeliveryContextSlot>();
  const pendingInvalidations = createPendingInvalidationRegistry();
  return {
    forContext(context) {
      let slot = slots.get(context.signal);
      if (!slot) {
        slot = createPromptDeliveryContextSlot(
          context,
          options,
          pendingInvalidations,
        );
        slots.set(context.signal, slot);
      }
      return slot;
    },
  };
}
