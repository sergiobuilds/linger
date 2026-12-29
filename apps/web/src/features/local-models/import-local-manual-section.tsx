import {
  ArrowRight01Icon,
  Cancel01Icon,
  FileImportIcon,
  Folder01Icon,
  FolderAddIcon,
} from "@hugeicons/core-free-icons";
import type { FormEvent } from "react";

import { AutoHeight } from "@/components/ui/auto-height";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localImportMessages as im } from "./local-import.messages";
import {
  basenameOfPath,
  type LocalModelScanRoot,
} from "./local-import-queries";

export interface ImportLocalManualSectionProps {
  readonly addingRoot: boolean;
  readonly busy: boolean;
  readonly canPickDirectory: boolean;
  readonly canPickModelFile: boolean;
  readonly hasNativePicker: boolean;
  readonly importingManualFile: boolean;
  readonly manualFilePath: string;
  readonly manualFolderPath: string;
  readonly manualMode: "file" | "folder";
  readonly manualOpen: boolean;
  readonly onManualFileChange: (value: string) => void;
  readonly onManualFileSubmit: (event: FormEvent) => void;
  readonly onManualFolderChange: (value: string) => void;
  readonly onManualFolderSubmit: (event: FormEvent) => void;
  readonly onManualModeChange: (mode: "file" | "folder") => void;
  readonly onManualOpenToggle: () => void;
  readonly onPickDirectory: () => void;
  readonly onPickModelFile: () => void;
  readonly onRemoveRoot: (path: string) => void;
  readonly savedRoots: readonly LocalModelScanRoot[];
}

export function ImportLocalManualSection({
  addingRoot,
  busy,
  canPickDirectory,
  canPickModelFile,
  hasNativePicker,
  importingManualFile,
  manualFilePath,
  manualFolderPath,
  manualMode,
  manualOpen,
  onManualFileChange,
  onManualFileSubmit,
  onManualFolderChange,
  onManualFolderSubmit,
  onManualModeChange,
  onManualOpenToggle,
  onPickDirectory,
  onPickModelFile,
  onRemoveRoot,
  savedRoots,
}: ImportLocalManualSectionProps) {
  const t = useT();

  return (
    <>
      {savedRoots.length > 0 ? (
        <div className="space-y-1.5">
          <p className="px-0.5 text-xs font-medium text-muted-foreground">
            {t(im.savedFoldersLabel)}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {savedRoots.map((root) => (
              <span
                className={cn(
                  "inline-flex max-w-full items-center gap-1.5 rounded-full border border-border/60 bg-muted/40 py-0.5 pr-1 pl-2.5 text-xs text-foreground",
                  !root.exists && "border-app-warning/40 text-app-warning",
                )}
                key={root.canonical_key}
                title={root.path}
              >
                <Icon
                  className="shrink-0 text-muted-foreground"
                  icon={Folder01Icon}
                  size={12}
                />
                <span className="max-w-48 truncate">
                  {basenameOfPath(root.path)}
                </span>
                {!root.exists ? (
                  <span className="text-[11px] text-app-warning">
                    ({t(im.savedFolderMissing)})
                  </span>
                ) : null}
                <button
                  aria-label={t(im.removeFolderAria, { path: root.path })}
                  className="grid size-4 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
                  data-voice-risk="never"
                  disabled={busy}
                  onClick={() => onRemoveRoot(root.path)}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={11} />
                </button>
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {hasNativePicker ? (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {canPickDirectory ? (
            <Button
              disabled={busy}
              onClick={onPickDirectory}
              size="compact"
              tone="secondary"
            >
              <Icon icon={FolderAddIcon} size={14} />
              {t(im.addFolderAction)}
            </Button>
          ) : null}
          {canPickModelFile ? (
            <Button
              disabled={busy}
              onClick={onPickModelFile}
              size="compact"
              tone="secondary"
            >
              <Icon icon={FileImportIcon} size={14} />
              {t(im.chooseFileAction)}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="border-t border-border/50 pt-3">
        {hasNativePicker ? (
          <button
            aria-expanded={manualOpen}
            className="flex items-center gap-1 rounded-md text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onManualOpenToggle}
            type="button"
          >
            <Icon
              className={cn(
                "transition-transform duration-150 motion-reduce:transition-none",
                manualOpen && "rotate-90",
              )}
              icon={ArrowRight01Icon}
              size={13}
            />
            {t(im.manualToggleLabel)}
          </button>
        ) : (
          <p className="text-xs font-medium text-muted-foreground">
            {t(im.manualToggleLabel)}
          </p>
        )}

        <AutoHeight open={!hasNativePicker || manualOpen}>
          <div className="mt-2.5 space-y-2.5 rounded-2xl bg-muted/35 p-3">
            <div className="inline-flex rounded-lg bg-muted p-0.5 text-xs">
              <button
                className={cn(
                  "rounded-md px-2.5 py-1 font-medium transition-colors",
                  manualMode === "file"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => onManualModeChange("file")}
                type="button"
              >
                {t(im.manualFileTab)}
              </button>
              <button
                className={cn(
                  "rounded-md px-2.5 py-1 font-medium transition-colors",
                  manualMode === "folder"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => onManualModeChange("folder")}
                type="button"
              >
                {t(im.manualFolderTab)}
              </button>
            </div>

            {manualMode === "file" ? (
              <form
                className="flex flex-col gap-2 sm:flex-row sm:items-end"
                onSubmit={onManualFileSubmit}
              >
                <Field
                  className="min-w-0 flex-1"
                  data-manual-gguf-path-input=""
                  disabled={busy}
                  label={t(im.manualFileLabel)}
                  onChange={(event) => onManualFileChange(event.target.value)}
                  placeholder={t(im.manualFilePlaceholder)}
                  value={manualFilePath}
                />
                <Button
                  className="shrink-0"
                  data-manual-import-submit=""
                  disabled={busy || manualFilePath.trim().length === 0}
                  loading={importingManualFile}
                  size="compact"
                  tone="primary"
                  type="submit"
                >
                  {t(im.manualFileSubmit)}
                </Button>
              </form>
            ) : (
              <form
                className="flex flex-col gap-2 sm:flex-row sm:items-end"
                onSubmit={onManualFolderSubmit}
              >
                <Field
                  className="min-w-0 flex-1"
                  data-manual-folder-path-input=""
                  disabled={busy}
                  label={t(im.manualFolderLabel)}
                  onChange={(event) => onManualFolderChange(event.target.value)}
                  placeholder={t(im.manualFolderPlaceholder)}
                  value={manualFolderPath}
                />
                <Button
                  className="shrink-0"
                  data-manual-folder-submit=""
                  disabled={busy || manualFolderPath.trim().length === 0}
                  loading={addingRoot}
                  size="compact"
                  tone="secondary"
                  type="submit"
                >
                  {t(im.manualFolderSubmit)}
                </Button>
              </form>
            )}
          </div>
        </AutoHeight>
      </div>
    </>
  );
}
