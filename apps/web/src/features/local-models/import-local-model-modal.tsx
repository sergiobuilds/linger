import { Alert02Icon, RefreshIcon } from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { getDesktopLocalModelsPicker } from "./desktop-local-models-storage";
import { ImportLocalCandidateRow } from "./import-local-candidate-row";
import { ImportLocalManualSection } from "./import-local-manual-section";
import { localImportMessages as im } from "./local-import.messages";
import {
  discoverLocalImportModels,
  importLocalModel,
  localImportErrorCopy,
  manageLocalScanRoots,
  type LocalModelImportCandidate,
  type LocalModelImportDiscoverResponse,
  type LocalModelScanRoot,
} from "./local-import-queries";
import { localModelsQueryKey } from "./local-models-queries";

interface ImportLocalModelModalProps {
  readonly computerId: string;
  readonly isLocalDesktop: boolean;
  readonly onClose: () => void;
  readonly tenantId: string;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === "AbortError"
    : error instanceof Error && error.name === "AbortError";
}

export function ImportLocalModelModal({
  computerId,
  isLocalDesktop,
  onClose,
  tenantId,
}: ImportLocalModelModalProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const desktopPicker = useMemo(
    () => (isLocalDesktop ? getDesktopLocalModelsPicker() : null),
    [isLocalDesktop],
  );
  const hasNativePicker = Boolean(
    desktopPicker?.pickDirectory || desktopPicker?.pickModelFile,
  );

  const [discovery, setDiscovery] =
    useState<LocalModelImportDiscoverResponse | null>(null);
  const [savedRoots, setSavedRoots] = useState<readonly LocalModelScanRoot[]>(
    [],
  );
  const [scanning, setScanning] = useState(true);
  const [scanError, setScanError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [importedIds, setImportedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [selectedMmproj, setSelectedMmproj] = useState<Record<string, string>>(
    {},
  );
  const [importingKey, setImportingKey] = useState<string | null>(null);
  const [manualOpen, setManualOpen] = useState(() => !hasNativePicker);
  const [manualMode, setManualMode] = useState<"file" | "folder">("file");
  const [manualFilePath, setManualFilePath] = useState("");
  const [manualFolderPath, setManualFolderPath] = useState("");

  const mountedRef = useRef(true);
  const scanAbortRef = useRef<AbortController | null>(null);

  const runScan = useCallback(async () => {
    if (!mountedRef.current) return;
    scanAbortRef.current?.abort();
    const controller = new AbortController();
    scanAbortRef.current = controller;
    setScanning(true);
    setScanError(null);
    try {
      const [discoverRes, rootsRes] = await Promise.all([
        discoverLocalImportModels(
          client,
          tenantId,
          computerId,
          {
            include_saved_roots: true,
            include_tier1: true,
            mode: "auto",
          },
          controller.signal,
        ),
        manageLocalScanRoots(
          client,
          tenantId,
          computerId,
          { op: "list" },
          controller.signal,
        ).catch(() => null),
      ]);
      if (!mountedRef.current || controller.signal.aborted) return;
      setDiscovery(discoverRes);
      if (rootsRes) setSavedRoots(rootsRes.roots);
    } catch (error) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        isAbortError(error)
      ) {
        return;
      }
      setScanError(
        error instanceof TeamHubError
          ? localImportErrorCopy(error.code, t)
          : t(im.errorFailed),
      );
    } finally {
      if (mountedRef.current && !controller.signal.aborted) {
        setScanning(false);
      }
    }
  }, [client, computerId, t, tenantId]);

  useEffect(() => {
    mountedRef.current = true;
    void runScan();
    return () => {
      mountedRef.current = false;
      scanAbortRef.current?.abort();
    };
  }, [runScan]);

  const importMutation = useMutation({
    mutationFn: (input: {
      candidateId?: string;
      displayName?: string;
      mmprojPath?: string;
      primaryPath: string;
      sourceLabel?: string;
      sourceTool?: string;
    }) =>
      importLocalModel(client, tenantId, computerId, {
        ...(input.displayName ? { display_name: input.displayName } : {}),
        ...(input.mmprojPath ? { mmproj_path: input.mmprojPath } : {}),
        primary_path: input.primaryPath,
        ...(input.sourceLabel ? { source_label: input.sourceLabel } : {}),
        ...(input.sourceTool ? { source_tool: input.sourceTool } : {}),
      }),
    onError: (error) => {
      setImportingKey(null);
      setActionError(
        error instanceof TeamHubError
          ? localImportErrorCopy(error.code, t)
          : t(im.errorFailed),
      );
    },
    onMutate: (input) => {
      setActionError(null);
      setImportingKey(input.candidateId ?? input.primaryPath);
    },
    onSuccess: (_response, input) => {
      if (mountedRef.current) {
        setImportingKey(null);
        if (input.candidateId) {
          setImportedIds((prev) => new Set(prev).add(input.candidateId!));
        } else {
          setManualFilePath("");
        }
      }
      void queryClient.invalidateQueries({
        queryKey: localModelsQueryKey(tenantId, computerId),
      });
      if (!input.candidateId && mountedRef.current) {
        void runScan();
      }
    },
  });

  const rootsMutation = useMutation({
    mutationFn: (input: { op: "add" | "remove"; path: string }) =>
      manageLocalScanRoots(client, tenantId, computerId, input),
    onError: (error) => {
      setActionError(
        error instanceof TeamHubError
          ? localImportErrorCopy(error.code, t)
          : t(im.errorFailed),
      );
    },
    onMutate: () => {
      setActionError(null);
    },
    onSuccess: (response, input) => {
      if (!mountedRef.current) return;
      setSavedRoots(response.roots);
      if (input.op === "add") {
        setManualFolderPath("");
      }
      void runScan();
    },
  });

  async function handlePickDirectory() {
    if (!desktopPicker?.pickDirectory) return;
    setActionError(null);
    try {
      const picked = await desktopPicker.pickDirectory();
      if (!picked.ok) {
        if (picked.code !== "CANCELLED") {
          setActionError(t(im.pickerFailed));
        }
        return;
      }
      rootsMutation.mutate({ op: "add", path: picked.path });
    } catch {
      setActionError(t(im.pickerFailed));
    }
  }

  async function handlePickModelFile() {
    if (!desktopPicker?.pickModelFile) return;
    setActionError(null);
    try {
      const picked = await desktopPicker.pickModelFile();
      if (!picked.ok) {
        if (picked.code !== "CANCELLED") {
          setActionError(t(im.pickerFailed));
        }
        return;
      }
      importMutation.mutate({
        primaryPath: picked.path,
        sourceTool: "manual",
      });
    } catch {
      setActionError(t(im.pickerFailed));
    }
  }

  function handleManualFileSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmed = manualFilePath.trim();
    if (!trimmed) return;
    importMutation.mutate({
      primaryPath: trimmed,
      sourceTool: "manual",
    });
  }

  function handleManualFolderSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmed = manualFolderPath.trim();
    if (!trimmed) return;
    rootsMutation.mutate({ op: "add", path: trimmed });
  }

  function mmprojValueFor(candidate: LocalModelImportCandidate): string {
    if (Object.hasOwn(selectedMmproj, candidate.candidate_id)) {
      return selectedMmproj[candidate.candidate_id] ?? "";
    }
    return candidate.mmproj_path ?? "";
  }

  const busy = importMutation.isPending || rootsMutation.isPending;
  const candidates = discovery?.candidates ?? [];
  const sources = discovery?.sources ?? [];

  return (
    <ModalDialog
      closeOnBackdrop
      description={t(im.modalDescription)}
      headerActions={
        <Button
          aria-label={t(im.rescan)}
          disabled={scanning || busy}
          onClick={() => void runScan()}
          size="compact"
          tone="ghost"
        >
          <Icon
            className={scanning ? "animate-spin" : undefined}
            icon={RefreshIcon}
            size={14}
          />
          <span className="hidden sm:inline">{t(im.rescan)}</span>
        </Button>
      }
      onClose={onClose}
      size="md"
      title={t(im.modalTitle)}
    >
      <div className="flex flex-col gap-4 px-5 py-4" data-import-local-modal="">
        {actionError ? (
          <FormFeedback tone="danger">{actionError}</FormFeedback>
        ) : null}

        {scanError ? (
          <FormFeedback tone="danger">{scanError}</FormFeedback>
        ) : null}

        {sources.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="sr-only">{t(im.sourcesLabel)}</span>
            {sources.map((source) => (
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs",
                  source.found && source.candidate_count > 0
                    ? "bg-muted/80 font-medium text-foreground"
                    : "bg-muted/35 text-muted-foreground/75",
                )}
                key={source.kind}
              >
                {source.candidate_count > 0
                  ? t(im.sourceCount, {
                      count: source.candidate_count,
                      label: source.label,
                    })
                  : source.label}
              </span>
            ))}
          </div>
        ) : null}

        {discovery?.truncated ? (
          <div
            className="flex items-start gap-2 rounded-xl bg-[var(--app-status-warning-surface)]/70 px-3 py-2 text-xs text-app-warning"
            role="status"
          >
            <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
            <span>{t(im.truncatedWarning)}</span>
          </div>
        ) : null}

        {discovery && discovery.warnings.length > 0 ? (
          <div className="rounded-xl bg-muted/45 px-3 py-2 text-xs text-muted-foreground">
            <p className="font-medium text-foreground/85">
              {t(im.warningsHeading)}
            </p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              {discovery.warnings.slice(0, 3).map((warning) => (
                <li key={`${warning.code}:${warning.path}`}>
                  {warning.detail || warning.code}
                  {warning.path ? ` (${warning.path})` : ""}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <section aria-label={t(im.discoveredHeading)} className="space-y-2">
          <div className="flex items-center justify-between px-0.5">
            <h3 className="text-xs font-medium text-muted-foreground">
              {t(im.discoveredHeading)}
            </h3>
          </div>

          {scanning && !discovery ? (
            <div
              aria-busy="true"
              className="space-y-2 rounded-2xl border border-border/60 bg-muted/20 p-3"
              role="status"
            >
              <span className="sr-only">{t(im.scanning)}</span>
              {[0, 1, 2].map((index) => (
                <div
                  className="flex items-center justify-between gap-3 py-1.5"
                  key={index}
                >
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <Skeleton className="h-4 w-44" />
                    <Skeleton className="h-3 w-60" />
                  </div>
                  <Skeleton className="h-7 w-16 rounded-full" />
                </div>
              ))}
            </div>
          ) : candidates.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-border/70 bg-muted/20 px-4 py-6 text-center">
              <p className="text-sm font-medium text-foreground">
                {t(im.noDiscoveredTitle)}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {t(im.noDiscoveredBody)}
              </p>
            </div>
          ) : (
            <div className="max-h-80 divide-y divide-border/50 overflow-y-auto rounded-2xl border border-border/60 bg-card">
              {candidates.map((candidate) => {
                const mmprojValue = mmprojValueFor(candidate);
                return (
                  <ImportLocalCandidateRow
                    alreadyImported={
                      candidate.already_managed ||
                      importedIds.has(candidate.candidate_id)
                    }
                    busy={busy}
                    candidate={candidate}
                    isImporting={importingKey === candidate.candidate_id}
                    key={candidate.candidate_id}
                    mmprojValue={mmprojValue}
                    onImport={() =>
                      importMutation.mutate({
                        candidateId: candidate.candidate_id,
                        displayName: candidate.display_name
                          .trim()
                          .slice(0, 120),
                        ...(mmprojValue ? { mmprojPath: mmprojValue } : {}),
                        primaryPath: candidate.primary_path,
                        sourceLabel: candidate.source_label,
                        sourceTool: candidate.source_kind,
                      })
                    }
                    onSelectMmproj={(nextPath) =>
                      setSelectedMmproj((prev) => ({
                        ...prev,
                        [candidate.candidate_id]: nextPath,
                      }))
                    }
                  />
                );
              })}
            </div>
          )}
        </section>

        <ImportLocalManualSection
          addingRoot={rootsMutation.isPending}
          busy={busy}
          canPickDirectory={Boolean(desktopPicker?.pickDirectory)}
          canPickModelFile={Boolean(desktopPicker?.pickModelFile)}
          hasNativePicker={hasNativePicker}
          importingManualFile={
            importMutation.isPending && importingKey === manualFilePath.trim()
          }
          manualFilePath={manualFilePath}
          manualFolderPath={manualFolderPath}
          manualMode={manualMode}
          manualOpen={manualOpen}
          onManualFileChange={setManualFilePath}
          onManualFileSubmit={handleManualFileSubmit}
          onManualFolderChange={setManualFolderPath}
          onManualFolderSubmit={handleManualFolderSubmit}
          onManualModeChange={setManualMode}
          onManualOpenToggle={() => setManualOpen((open) => !open)}
          onPickDirectory={() => void handlePickDirectory()}
          onPickModelFile={() => void handlePickModelFile()}
          onRemoveRoot={(path) => rootsMutation.mutate({ op: "remove", path })}
          savedRoots={savedRoots}
        />

        <p className="text-xs text-muted-foreground/85">
          {t(im.zeroCopyFootnote)}
        </p>
      </div>
    </ModalDialog>
  );
}
