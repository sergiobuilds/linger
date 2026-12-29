import {
  Add01Icon,
  Cancel01Icon,
  ServerStack01Icon,
  RefreshIcon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { settingsCardClassName } from "@/features/settings/settings-ui";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { ByokCombobox } from "./byok-combobox";
import {
  byokContextLabel,
  type ByokDraftState,
  effectiveByokModelIds,
  initialByokDraft,
  isByokDraftDirty,
  savedByokModelIds,
  savedEndpoint,
  supportsByokMultiModelVersion,
  normalizeByokFullUrl,
  parseByokFullUrl,
  parseHostedUrl,
} from "./byok-endpoint";
import { byokFailureCopy, byokProtocolLabels } from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import { invalidateOfflineComputer } from "./local-models-queries";
import type { ModelSourceSwitcher } from "./model-source-panel";
import {
  type ByokEndpointInput,
  type ByokInput,
  type ByokTestRequest,
  listByokModels,
  type ModelSourceStatus,
  testByokEndpoint,
} from "./model-source-queries";

function sameEndpointOrigin(
  savedUrl: string | undefined,
  nextOrigin: string | undefined,
) {
  const trimmedSaved = savedUrl?.trim();
  if (!trimmedSaved || !nextOrigin) return false;
  try {
    return new URL(trimmedSaved).origin === nextOrigin;
  } catch {
    return false;
  }
}

const failureCopy = (error: unknown, t: Translate) =>
  error instanceof TeamHubError
    ? byokFailureCopy(error.code, error.message, t)
    : byokFailureCopy(undefined, "", t);

function abortController(ref: { current: AbortController | null }) {
  ref.current?.abort();
  ref.current = null;
}

const MAX_BYOK_ENABLED_MODELS = 64;

type ByokDraftAction =
  | { type: "addModel"; value?: string }
  | { type: "removeModel"; value: string }
  | { type: "setAudio"; value: boolean }
  | { type: "setDefaultModel"; value: string }
  | { type: "normalizeUrl" }
  | { type: "setApiKey"; value: string }
  | { type: "setModelId"; singleModel?: boolean; value: string }
  | { type: "setUrl"; value: string }
  | { type: "toggleModel"; value: string }
  | { type: "trimModelId" };

function byokDraftReducer(
  state: ByokDraftState,
  action: ByokDraftAction,
): ByokDraftState {
  switch (action.type) {
    case "setAudio":
      return { ...state, audio: action.value };
    case "setUrl":
      return { ...state, urlValue: action.value };
    case "normalizeUrl":
      return { ...state, urlValue: normalizeByokFullUrl(state.urlValue) };
    case "setApiKey":
      return { ...state, apiKey: action.value };
    case "setModelId":
      return {
        ...state,
        modelId: action.value,
        ...(action.singleModel ? { modelIds: [] } : {}),
      };
    case "trimModelId":
      return { ...state, modelId: state.modelId.trim() };
    case "addModel": {
      const target = (action.value ?? state.modelId).trim();
      const next = effectiveByokModelIds(state);
      if (
        target &&
        !next.includes(target) &&
        next.length < MAX_BYOK_ENABLED_MODELS
      ) {
        next.push(target);
      }
      return { ...state, modelId: "", modelIds: next };
    }
    case "toggleModel": {
      const target = action.value.trim();
      if (!target) return state;
      const effective = effectiveByokModelIds(state);
      const exists = effective.includes(target);
      const next = exists
        ? effective.filter((id) => id !== target)
        : effective.length < MAX_BYOK_ENABLED_MODELS
          ? [...effective, target]
          : effective;
      return { ...state, modelId: "", modelIds: next };
    }
    case "removeModel": {
      const target = action.value.trim();
      const next = (state.modelIds ?? []).filter((id) => id !== target);
      return {
        ...state,
        modelId: state.modelId.trim() === target ? "" : state.modelId,
        modelIds: next,
      };
    }
    case "setDefaultModel": {
      const target = action.value.trim();
      const effective = effectiveByokModelIds(state);
      if (!effective.includes(target)) return state;
      return {
        ...state,
        modelId: "",
        modelIds: [target, ...effective.filter((id) => id !== target)],
      };
    }
  }
}

/**
 * The person's own endpoint, edited in place as one full URL, an API key, and
 * a model ID. The API key goes
 * to the Computer, which keeps it private; Linger never shows it again.
 */
export function ByokPanel({
  hosted = false,
  computerId,
  daemonVersion,
  disabled,
  draft,
  onDraftChange,
  status,
  switcher,
  tenantId,
}: {
  computerId: string;
  daemonVersion?: string;
  hosted?: boolean;
  disabled: boolean;
  /** Preserved form state across Local model ↔ BYOK tab switches on one Computer. */
  draft?: ByokDraftState;
  onDraftChange: (draft: ByokDraftState | null) => void;
  status: ModelSourceStatus;
  switcher: ModelSourceSwitcher;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const saved = savedEndpoint(status, hosted);
  const initialDraft = initialByokDraft(status, hosted);
  const initialUrl = initialDraft.urlValue;
  const savedModels = savedByokModelIds(saved);
  const hasSavedConfig = !initialDraft.editing;
  const currentDraft = draft ?? initialDraft;
  const { apiKey, modelId, urlValue } = currentDraft;
  const committedModelIds = currentDraft.modelIds ?? [];

  function dispatchDraft(action: ByokDraftAction) {
    const next = byokDraftReducer(currentDraft, action);
    if (hosted && (action.type === "setUrl" || action.type === "setApiKey"))
      next.audio = false;
    onDraftChange({ ...next, editing: true });
  }

  const [apiKeyVisible, setApiKeyVisible] = useState(false);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const ids = useId();

  const parsedUrl = hosted
    ? parseHostedUrl(urlValue)
    : parseByokFullUrl(urlValue, {
        preserveEmptyEndpointForUrl:
          saved.configured && !saved.endpoint ? initialUrl : undefined,
        preserveProtocol: saved.configured ? saved.protocol : undefined,
      });
  const urlInvalid = urlValue.trim() !== "" && !parsedUrl;
  // Never reuse a saved key when the owner points BYOK at a different host.
  const canReuseSavedKey =
    saved.key_saved &&
    (!saved.base_url || sameEndpointOrigin(saved.base_url, parsedUrl?.origin));

  const address: ByokEndpointInput | null = parsedUrl
    ? {
        base_url: parsedUrl.baseUrl,
        endpoint: parsedUrl.endpoint,
        path: parsedUrl.path,
        protocol: parsedUrl.protocol,
        ...(apiKey
          ? { api_key: apiKey }
          : canReuseSavedKey
            ? { reuse_saved_key: true }
            : {}),
      }
    : null;
  const trimmedModelId = modelId.trim();
  // The Computer decides whether the endpoint needs a key: one on this
  // computer or the local network may have none.
  const active = hosted
    ? status.self_hosted?.active
    : status.mode === "byok" && !status.self_hosted?.active;
  const dirty = isByokDraftDirty(currentDraft, status, hosted);

  const modelsAbortRef = useRef<AbortController | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      abortController(modelsAbortRef);
      abortController(testAbortRef);
    },
    [],
  );

  function syncOfflineIfNeeded(error: unknown) {
    if (
      error instanceof TeamHubError &&
      error.code === "LOCAL_COMPUTER_OFFLINE"
    ) {
      void invalidateOfflineComputer(queryClient, tenantId, computerId);
    }
  }

  const models = useMutation({
    mutationFn: async (body: ByokEndpointInput) => {
      abortController(modelsAbortRef);
      const controller = new AbortController();
      modelsAbortRef.current = controller;
      try {
        return await listByokModels(
          client,
          tenantId,
          computerId,
          hosted ? { ...body, self_hosted: true } : body,
          controller.signal,
        );
      } catch (error) {
        if (!controller.signal.aborted) syncOfflineIfNeeded(error);
        throw error;
      } finally {
        if (modelsAbortRef.current === controller) {
          modelsAbortRef.current = null;
        }
      }
    },
  });
  const test = useMutation({
    mutationFn: async (body: ByokTestRequest) => {
      abortController(testAbortRef);
      const controller = new AbortController();
      testAbortRef.current = controller;
      try {
        return await testByokEndpoint(
          client,
          tenantId,
          computerId,
          body,
          controller.signal,
        );
      } catch (error) {
        if (!controller.signal.aborted) syncOfflineIfNeeded(error);
        throw error;
      } finally {
        if (testAbortRef.current === controller) {
          testAbortRef.current = null;
        }
      }
    },
  });
  const listed = models.data?.models ?? [];
  const unchanged = hasSavedConfig && urlValue === initialUrl && apiKey === "";
  const kit = hosted
    ? (models.data?.kit ??
      (unchanged && models.isIdle ? status.self_hosted?.kit : undefined))
    : undefined;
  const audio = kit && (models.data?.audio ?? status.self_hosted?.kit);
  const supportsMultiModel =
    status.direct_pi === true &&
    (!hosted || kit === false) &&
    supportsByokMultiModelVersion(daemonVersion);
  const enabledModels = supportsMultiModel
    ? effectiveByokModelIds(currentDraft)
    : trimmedModelId
      ? [trimmedModelId]
      : [];
  const primaryModelId = enabledModels[0] ?? "";
  const input: ByokInput | null =
    address && primaryModelId
      ? {
          ...address,
          model_id: primaryModelId,
          ...(supportsMultiModel && enabledModels.length > 1
            ? { model_ids: enabledModels }
            : {}),
        }
      : null;
  const modelsMatchSaved =
    enabledModels.length === savedModels.length &&
    enabledModels.every((id, index) => id === savedModels[index]);
  const complete = Boolean(
    input &&
    enabledModels.length > 0 &&
    (!hosted ||
      (kit !== undefined &&
        (!kit || enabledModels.length === 1) &&
        (models.data
          ? enabledModels.every((id) => listed.some((item) => item.id === id))
          : unchanged && modelsMatchSaved))),
  );

  const modelOptions = listed.map((model) => ({
    detail:
      [
        model.name,
        model.context_window
          ? byokContextLabel(model.context_window, t)
          : undefined,
        model.concurrency
          ? t(m.hostedConcurrency, { count: model.concurrency })
          : undefined,
      ]
        .filter(Boolean)
        .join(" · ") || undefined,
    value: model.id,
  }));

  function resetTest() {
    abortController(testAbortRef);
    test.reset();
  }
  function resetAll() {
    abortController(modelsAbortRef);
    models.reset();
    setMenuOpen(false);
    resetTest();
  }

  function submitByok() {
    if (!input || !parsedUrl || !complete || disabled) return;
    abortController(modelsAbortRef);
    if (models.isPending) models.reset();
    abortController(testAbortRef);
    if (test.isPending) test.reset();
    if (hosted) {
      switcher.request({
        self_hosted: input,
        mode: kit ? "local" : "byok",
        runtime: "pi",
        ...(kit ? { kit_audio: Boolean(audio && currentDraft.audio) } : {}),
      });
      return;
    }
    const directPi = status.direct_pi === true;
    const legacyRuntime =
      !directPi &&
      status.mode === "byok" &&
      saved.configured &&
      normalizeByokFullUrl(urlValue) === initialUrl
        ? status.runtime
        : parsedUrl.protocol === "anthropic"
          ? "claude"
          : parsedUrl.protocol === "openai-responses"
            ? "codex"
            : "pi";
    switcher.request({
      byok: input,
      mode: "byok",
      runtime: directPi ? "pi" : legacyRuntime,
    });
  }

  function save(event: FormEvent) {
    event.preventDefault();
    submitByok();
  }

  function runTest() {
    if (hosted) {
      if (address) models.mutate(address);
      return;
    }
    if (!input) return;
    test.mutate({ byok: input });
  }

  function cancelEditing() {
    setApiKeyVisible(false);
    onDraftChange(null);
    resetAll();
  }

  // The last test answers in place until the input it describes changes.
  const testResultNode = test.isSuccess ? (
    <p className="truncate text-xs text-muted-foreground" role="status">
      {t(m.byokConnected)}
    </p>
  ) : test.isError ? (
    <p
      className="text-xs text-app-danger [overflow-wrap:anywhere]"
      role="alert"
    >
      {t(m.byokCouldNotConnect)}: {failureCopy(test.error, t)}
    </p>
  ) : null;

  const urlHintId = `${ids}-url-hint`;
  const modelHintId = `${ids}-model-hint`;

  // One endpoint per Computer, so its settings are the page: no summary to
  // open, and Save appears once something changes.
  return (
    <form aria-label={t(hosted ? m.modeHosted : m.modeByok)} onSubmit={save}>
      <div className={settingsCardClassName}>
        <ByokRow
          description={
            hosted
              ? t(m.hostedHint)
              : parsedUrl
                ? byokProtocolLabels[parsedUrl.protocol]
                : undefined
          }
          htmlFor={`${ids}-url`}
          label={t(hosted ? m.hostedUrl : m.byokUrl)}
        >
          <input
            aria-describedby={urlInvalid ? urlHintId : undefined}
            aria-invalid={urlInvalid || undefined}
            autoComplete="off"
            className="ui-field-control ui-field-quiet w-full text-sm"
            disabled={disabled}
            id={`${ids}-url`}
            inputMode="url"
            onBlur={() => dispatchDraft({ type: "normalizeUrl" })}
            onChange={(event) => {
              dispatchDraft({ type: "setUrl", value: event.target.value });
              resetAll();
            }}
            placeholder={
              hosted
                ? "https://models.example.com"
                : "https://api.openai.com/v1/chat/completions"
            }
            spellCheck={false}
            value={urlValue}
          />
          {urlInvalid ? (
            <p className="mt-1.5 text-xs text-app-danger" id={urlHintId}>
              {t(hosted ? m.hostedUrlInvalid : m.byokUrlInvalid)}
            </p>
          ) : null}
        </ByokRow>

        <ByokRow htmlFor={`${ids}-key`} label={t(m.apiKey)}>
          <div className="relative">
            <input
              autoComplete="new-password"
              className="ui-field-control ui-field-quiet w-full pr-9 text-sm"
              disabled={disabled}
              id={`${ids}-key`}
              onChange={(event) => {
                dispatchDraft({ type: "setApiKey", value: event.target.value });
                resetAll();
              }}
              placeholder={canReuseSavedKey ? t(m.keySavedHint) : undefined}
              type={apiKeyVisible ? "text" : "password"}
              value={apiKey}
            />
            {apiKey ? (
              <button
                aria-label={t(
                  apiKeyVisible ? m.byokMaskApiKey : m.byokShowApiKey,
                )}
                aria-pressed={apiKeyVisible}
                className="absolute inset-y-0 right-1 my-auto grid size-7 place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                disabled={disabled}
                onClick={() => setApiKeyVisible((visible) => !visible)}
                title={t(apiKeyVisible ? m.byokMaskApiKey : m.byokShowApiKey)}
                type="button"
              >
                <Icon icon={apiKeyVisible ? ViewOffIcon : ViewIcon} size={14} />
              </button>
            ) : null}
          </div>
        </ByokRow>

        <ByokRow
          alignTop={supportsMultiModel && committedModelIds.length > 0}
          description={
            supportsMultiModel && enabledModels.length > 1
              ? t(m.byokModelsCount, { count: enabledModels.length })
              : undefined
          }
          htmlFor={`${ids}-model`}
          label={t(m.model)}
        >
          <ByokCombobox
            aria-describedby={models.isError ? modelHintId : undefined}
            disabled={disabled}
            id={`${ids}-model`}
            label={t(m.model)}
            onCommit={() => dispatchDraft({ type: "trimModelId" })}
            onEnter={
              supportsMultiModel &&
              trimmedModelId !== "" &&
              committedModelIds.length > 0
                ? () => {
                    dispatchDraft({ type: "addModel" });
                    resetTest();
                    return true;
                  }
                : undefined
            }
            onOpenChange={setMenuOpen}
            onToggleOption={
              supportsMultiModel
                ? (optionValue) => {
                    dispatchDraft({ type: "toggleModel", value: optionValue });
                    resetTest();
                  }
                : undefined
            }
            onValueChange={(value) => {
              dispatchDraft({
                singleModel: !supportsMultiModel,
                type: "setModelId",
                value,
              });
              resetTest();
            }}
            open={menuOpen}
            options={modelOptions}
            placeholder={
              supportsMultiModel && committedModelIds.length > 0
                ? t(m.byokAddModelPlaceholder)
                : "provider/model-name"
            }
            selectedValues={supportsMultiModel ? enabledModels : undefined}
            trailing={
              <>
                {supportsMultiModel &&
                trimmedModelId !== "" &&
                !committedModelIds.includes(trimmedModelId) &&
                enabledModels.length < MAX_BYOK_ENABLED_MODELS ? (
                  <Button
                    aria-label={t(m.byokAddModel)}
                    className="size-7!"
                    disabled={disabled}
                    onClick={() => {
                      dispatchDraft({ type: "addModel" });
                      resetTest();
                    }}
                    size="compactIcon"
                    title={t(m.byokAddModel)}
                    tone="ghost"
                  >
                    <Icon icon={Add01Icon} size={14} />
                  </Button>
                ) : null}
                <Button
                  aria-busy={models.isPending || undefined}
                  aria-label={t(m.listModels)}
                  disabled={disabled || !address || models.isPending}
                  onClick={() => {
                    if (!address) return;
                    models.mutate(address, {
                      onSuccess: () => setMenuOpen(true),
                    });
                  }}
                  className="size-7!"
                  size="compactIcon"
                  title={t(m.listModels)}
                  tone="ghost"
                >
                  {models.isPending ? (
                    <Spinner size={14} />
                  ) : (
                    <Icon icon={RefreshIcon} size={14} />
                  )}
                </Button>
              </>
            }
            value={modelId}
          />
          {supportsMultiModel && committedModelIds.length > 0 ? (
            <div
              aria-label={t(m.byokEnabledModels)}
              className="mt-2 flex flex-wrap gap-1.5"
              role="list"
            >
              {committedModelIds.map((id, index) => {
                const isPrimary = index === 0;
                const showDefaultBadge = enabledModels.length > 1;
                return (
                  <span
                    className="inline-flex max-w-full items-center gap-1 rounded-lg border border-border/60 bg-muted/45 py-1 pr-1 pl-2.5 text-xs text-foreground"
                    key={id}
                    role="listitem"
                  >
                    {showDefaultBadge && !isPrimary ? (
                      <button
                        aria-label={t(m.byokSetDefaultModel, { model: id })}
                        className="truncate font-mono text-xs text-foreground transition-colors hover:text-app-link focus-visible:outline-none focus-visible:underline"
                        disabled={disabled}
                        onClick={() => {
                          dispatchDraft({ type: "setDefaultModel", value: id });
                          resetTest();
                        }}
                        title={t(m.byokSetDefaultModel, { model: id })}
                        type="button"
                      >
                        {id}
                      </button>
                    ) : (
                      <span className="truncate font-mono text-xs">{id}</span>
                    )}
                    {showDefaultBadge && isPrimary ? (
                      <span className="shrink-0 rounded bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {t(m.byokDefaultModel)}
                      </span>
                    ) : null}
                    <button
                      aria-label={t(m.byokRemoveModel, { model: id })}
                      className="grid size-5 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                      data-voice-risk="never"
                      disabled={disabled}
                      onClick={() => {
                        dispatchDraft({ type: "removeModel", value: id });
                        resetTest();
                      }}
                      title={t(m.byokRemoveModel, { model: id })}
                      type="button"
                    >
                      <Icon icon={Cancel01Icon} size={12} />
                    </button>
                  </span>
                );
              })}
            </div>
          ) : null}
          {models.isError ? (
            <p
              className="mt-1.5 text-xs text-app-danger [overflow-wrap:anywhere]"
              id={modelHintId}
            >
              {failureCopy(models.error, t)}
            </p>
          ) : null}
        </ByokRow>
        {audio ? (
          <ByokRow htmlFor={ids + "-audio"} label={t(m.hostedAudio)}>
            <input
              type="checkbox"
              disabled={disabled}
              id={ids + "-audio"}
              checked={Boolean(currentDraft.audio)}
              onChange={(event) =>
                dispatchDraft({ type: "setAudio", value: event.target.checked })
              }
            />
          </ByokRow>
        ) : null}
      </div>

      <div className="mt-3 flex min-h-7 items-center gap-2 px-1">
        <div className="min-w-0 flex-1">
          {kit !== undefined ? (
            <div
              role="status"
              className="flex items-center gap-1.5 text-xs text-muted-foreground"
            >
              {kit ? <Icon icon={ServerStack01Icon} size={16} /> : null}
              {[
                t(kit ? m.hostedKit : m.hostedStandard),
                models.data && !listed.length ? t(m.hostedEmpty) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </div>
          ) : (
            testResultNode
          )}
        </div>
        {hosted && hasSavedConfig && !dirty ? (
          <Button
            disabled={disabled}
            data-voice-risk="never"
            onClick={() => setConfirmRemoval(true)}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(m.hostedRemove)}
          </Button>
        ) : null}
        {confirmRemoval ? (
          <ModalDialog
            title={t(m.hostedRemove)}
            onClose={() => setConfirmRemoval(false)}
            size="md"
            footer={
              <>
                <Button type="button" onClick={() => setConfirmRemoval(false)}>
                  {t(commonMessages.cancel)}
                </Button>
                <Button
                  type="button"
                  data-voice-risk="never"
                  tone="danger"
                  disabled={disabled}
                  onClick={() => {
                    setConfirmRemoval(false);
                    resetAll();
                    switcher.request({
                      mode: "byok",
                      forget_self_hosted: true,
                    });
                  }}
                >
                  {t(m.hostedConfirmRemove)}
                </Button>
              </>
            }
          >
            <p className="px-5 py-4 text-sm text-muted-foreground">
              {t(m.hostedRemoveHelp)}
            </p>
          </ModalDialog>
        ) : null}
        <Button
          disabled={disabled || (hosted ? !address : !complete)}
          loading={hosted ? models.isPending : test.isPending}
          onClick={runTest}
          size="compact"
          tone="subtle"
        >
          {t(m.byokTest)}
        </Button>
        {dirty && hasSavedConfig ? (
          <Button
            disabled={disabled}
            onClick={cancelEditing}
            size="compact"
            tone="ghost"
          >
            {t(commonMessages.cancel)}
          </Button>
        ) : null}
        {dirty || !hasSavedConfig ? (
          <Button
            disabled={disabled || !complete}
            loading={
              hosted
                ? Boolean(switcher.pending?.self_hosted)
                : switcher.pending?.mode === "byok"
            }
            size="compact"
            tone="primary"
            type="submit"
          >
            {t(
              active
                ? commonMessages.save
                : hosted
                  ? m.hostedSave
                  : m.saveAndSwitch,
            )}
          </Button>
        ) : !active ? (
          <Button
            disabled={disabled || !complete}
            loading={
              hosted
                ? Boolean(switcher.pending?.self_hosted)
                : switcher.pending?.mode === "byok"
            }
            onClick={submitByok}
            size="compact"
            tone="primary"
          >
            {t(m.switchModel)}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

/** A BYOK setting laid out like every other Settings row. */
function ByokRow({
  alignTop = false,
  children,
  description,
  htmlFor,
  label,
}: {
  alignTop?: boolean;
  children: ReactNode;
  description?: string;
  htmlFor: string;
  label: string;
}) {
  // A SettingRow whose label is a <label>: fields are 36px, so the padding is
  // trimmed to keep the row at the shared 56px.
  return (
    <div
      className={
        alignTop
          ? "flex min-h-14 flex-col gap-3 px-4 py-2.5 sm:flex-row sm:items-start sm:justify-between"
          : "flex min-h-14 flex-col gap-3 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between"
      }
    >
      <div className={alignTop ? "min-w-0 sm:pt-1.5" : "min-w-0"}>
        <label
          className="block text-sm font-medium text-foreground"
          htmlFor={htmlFor}
        >
          {label}
        </label>
        {description ? (
          <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <div className="w-full shrink-0 sm:w-[26rem]">{children}</div>
    </div>
  );
}
