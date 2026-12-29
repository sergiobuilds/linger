import { Alert02Icon, Tick02Icon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localImportMessages as im } from "./local-import.messages";
import {
  basenameOfPath,
  type LocalModelImportCandidate,
} from "./local-import-queries";
import { contextThousands, formatGigabytes } from "./local-models-rules";

type UnimportableReason = NonNullable<
  LocalModelImportCandidate["unimportable_reason"]
>;

const unimportableReasonCopy: Record<UnimportableReason, Message<string>> = {
  cloud_placeholder: im.unimportableCloudPlaceholder,
  extensionless_split_unsupported: im.unimportableExtensionlessSplit,
  incomplete_shards: im.unimportableIncompleteShards,
  invalid_gguf: im.unimportableInvalidGguf,
  lora_adapter: im.unimportableLoraAdapter,
  mmproj_only: im.unimportableMmprojOnly,
  permission_denied: im.unimportablePermissionDenied,
};

function unimportableLabel(
  reason: LocalModelImportCandidate["unimportable_reason"],
  t: ReturnType<typeof useT>,
): string {
  if (reason && Object.hasOwn(unimportableReasonCopy, reason)) {
    return t(unimportableReasonCopy[reason]);
  }
  return t(im.unimportableGeneric);
}

function fitTone(status: LocalModelImportCandidate["memory_status"]): string {
  switch (status) {
    case "comfortable":
      return "text-app-success";
    case "tight":
      return "text-app-warning";
    case "exceeds":
      return "text-app-danger";
    default:
      return "text-muted-foreground";
  }
}

function fitLabel(
  status: LocalModelImportCandidate["memory_status"],
  t: ReturnType<typeof useT>,
): string {
  switch (status) {
    case "comfortable":
      return t(im.fitComfortable);
    case "tight":
      return t(im.fitTight);
    case "exceeds":
      return t(im.fitExceeds);
    default:
      return t(im.fitUnknown);
  }
}

export interface ImportLocalCandidateRowProps {
  readonly alreadyImported: boolean;
  readonly busy: boolean;
  readonly candidate: LocalModelImportCandidate;
  readonly isImporting: boolean;
  readonly mmprojValue: string;
  readonly onImport: () => void;
  readonly onSelectMmproj: (mmprojPath: string) => void;
}

export function ImportLocalCandidateRow({
  alreadyImported,
  busy,
  candidate,
  isImporting,
  mmprojValue,
  onImport,
  onSelectMmproj,
}: ImportLocalCandidateRowProps) {
  const t = useT();
  const ctxK = candidate.gguf_meta?.n_ctx_train
    ? contextThousands(candidate.gguf_meta.n_ctx_train)
    : undefined;
  const metaParts: string[] = [];
  if (candidate.quant) metaParts.push(candidate.quant);
  if (candidate.gguf_meta?.architecture) {
    metaParts.push(
      candidate.gguf_meta.moe
        ? `${candidate.gguf_meta.architecture} · ${t(im.badgeMoe)}`
        : candidate.gguf_meta.architecture,
    );
  }
  metaParts.push(formatGigabytes(candidate.weights_bytes, t));
  if (ctxK !== undefined) {
    metaParts.push(t(im.contextK, { thousands: ctxK }));
  }
  if (candidate.sharded) {
    metaParts.push(t(im.shardCount, { count: candidate.shard_count }));
  }

  return (
    <div
      className="flex flex-col gap-2 px-3.5 py-3"
      data-import-candidate={candidate.candidate_id}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-sm font-medium text-foreground">
              {candidate.display_name}
            </span>
            <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-muted/80 px-2 text-[11px] font-medium text-muted-foreground">
              {candidate.source_label}
            </span>
          </div>
          <p className="mt-0.5 text-xs leading-relaxed tabular-nums text-muted-foreground">
            {metaParts.map((part, partIndex) => (
              <span key={`${part}-${partIndex}`}>
                <span className="whitespace-nowrap">
                  {part}
                  <span aria-hidden className="text-muted-foreground/60">
                    {"\u00a0·"}
                  </span>
                </span>{" "}
              </span>
            ))}
            <span
              className={cn(
                "font-medium whitespace-nowrap",
                fitTone(candidate.memory_status),
              )}
            >
              {fitLabel(candidate.memory_status, t)}
            </span>
          </p>
        </div>
        <div className="shrink-0">
          {alreadyImported ? (
            <span className="inline-flex h-7 items-center gap-1 rounded-full bg-muted/70 px-2.5 text-xs font-medium text-muted-foreground">
              <Icon icon={Tick02Icon} size={13} />
              {t(im.badgeImported)}
            </span>
          ) : !candidate.importable ? (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-app-warning">
              <Icon icon={Alert02Icon} size={13} />
              {candidate.missing_shards.length > 0
                ? t(im.missingShardsSummary, {
                    count: candidate.missing_shards.length,
                  })
                : unimportableLabel(candidate.unimportable_reason, t)}
            </span>
          ) : (
            <Button
              disabled={busy}
              loading={isImporting}
              onClick={onImport}
              size="compact"
              tone="primary"
            >
              {isImporting ? t(im.actionImporting) : t(im.actionImport)}
            </Button>
          )}
        </div>
      </div>

      {candidate.importable &&
      !alreadyImported &&
      candidate.mmproj_candidates.length > 0 ? (
        <label className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="shrink-0">{t(im.mmprojSelectLabel)}</span>
          <select
            aria-label={t(im.mmprojSelectLabel)}
            className="min-w-0 flex-1 truncate rounded-lg border border-border/70 bg-background py-1 pr-7 pl-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            disabled={busy}
            onChange={(event) => onSelectMmproj(event.target.value)}
            value={mmprojValue}
          >
            <option value="">{t(im.mmprojNoneOption)}</option>
            {candidate.mmproj_candidates.map((mmproj) => {
              const fileName = basenameOfPath(mmproj.path);
              return (
                <option key={mmproj.path} value={mmproj.path}>
                  {mmproj.recommended
                    ? t(im.mmprojRecommendedOption, {
                        name: fileName,
                      })
                    : fileName}
                </option>
              );
            })}
          </select>
        </label>
      ) : null}
    </div>
  );
}
