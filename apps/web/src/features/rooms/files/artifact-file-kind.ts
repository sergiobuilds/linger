import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { formatBytes } from "@/lib/format-bytes";

import { chatMessages } from "../chat/chat.messages";
import {
  getOfficePreviewExtension,
  officePreviewMediaTypes,
} from "./office-preview-file-metadata";

const archiveExtensions = new Set([
  "7z",
  "bz2",
  "gz",
  "gzip",
  "rar",
  "tar",
  "tgz",
  "xz",
  "zip",
]);
const audioExtensions = new Set([
  "aac",
  "aif",
  "aiff",
  "flac",
  "m4a",
  "mp3",
  "oga",
  "ogg",
  "opus",
  "wav",
]);
const codeExtensions = new Set([
  "c",
  "cjs",
  "conf",
  "cpp",
  "css",
  "cts",
  "go",
  "graphql",
  "h",
  "hpp",
  "htm",
  "html",
  "ini",
  "java",
  "js",
  "json",
  "jsx",
  "kt",
  "less",
  "mermaid",
  "mjs",
  "mmd",
  "mts",
  "php",
  "proto",
  "py",
  "rb",
  "rs",
  "scss",
  "sh",
  "sql",
  "svelte",
  "swift",
  "toml",
  "ts",
  "tsx",
  "vue",
  "xml",
  "yaml",
  "yml",
]);
const imageExtensions = new Set([
  "avif",
  "bmp",
  "gif",
  "heic",
  "heif",
  "ico",
  "jpeg",
  "jpg",
  "png",
  "svg",
  "webp",
]);
const spreadsheetExtensions = new Set([
  "csv",
  "numbers",
  "ods",
  "tsv",
  "xls",
  "xlsx",
]);
const videoExtensions = new Set([
  "3gp",
  "avi",
  "m4v",
  "mkv",
  "mov",
  "mp4",
  "ogv",
  "rmvb",
  "webm",
]);
const pdfExtensions = new Set(["pdf"]);
const wordExtensions = new Set(["doc", "docx", "pages", "rtf"]);
const powerpointExtensions = new Set(["key", "odp", "ppt", "pptx"]);
const markdownExtensions = new Set(["md", "markdown"]);
const htmlExtensions = new Set(["htm", "html"]);
const textExtensions = new Set(["log", "plain_text", "txt"]);
const scriptExtensions = new Set(["bat", "cmd", "command", "ps1"]);
const syntheticExtensions = new Set(["binary"]);
// Common English words that are valid only after an explicit dot (`.key`,
// `.less`, `.numbers`, `.pages`, `.conf`, `.swift`, `.mermaid`) so
// extensionless titles like "API key", "Work less", "Q3 numbers", or
// "Swift guide" are never misclassified.
const dotOnlyExtensions = new Set([
  "conf",
  "key",
  "less",
  "mermaid",
  "numbers",
  "pages",
  "swift",
]);
const validExtensionPattern = /^(?=.*[a-z])[a-z0-9_]+$/u;
const knownExtensions = new Set([
  ...archiveExtensions,
  ...audioExtensions,
  ...codeExtensions,
  ...htmlExtensions,
  ...imageExtensions,
  ...markdownExtensions,
  ...pdfExtensions,
  ...powerpointExtensions,
  ...spreadsheetExtensions,
  ...textExtensions,
  ...videoExtensions,
  ...wordExtensions,
  "workflow",
]);

export type ArtifactFileKind =
  | "archive"
  | "audio"
  | "code"
  | "document"
  | "html"
  | "image"
  | "markdown"
  | "pdf"
  | "presentation"
  | "spreadsheet"
  | "video"
  | "workflow";

export type FileCardKind =
  | "pdf"
  | "word"
  | "spreadsheet"
  | "presentation"
  | "markdown"
  | "code"
  | "html"
  | "archive"
  | "video"
  | "image"
  | "audio"
  | "generic";

type MediaTypeClassification =
  | { readonly artifact: ArtifactFileKind; readonly card: FileCardKind }
  | { readonly artifact: undefined; readonly card: FileCardKind };

// A format or app name is the same in every language; a kind is a message.
const fileKindLabels: Record<ArtifactFileKind, Message | string> = {
  archive: chatMessages.fileTypeArchive,
  audio: chatMessages.fileTypeAudio,
  code: chatMessages.fileTypeCode,
  document: chatMessages.fileTypeDocument,
  html: "HTML",
  image: chatMessages.fileTypeImage,
  markdown: "Markdown",
  pdf: "PDF",
  presentation: "PowerPoint",
  spreadsheet: "Excel",
  video: chatMessages.fileTypeVideo,
  workflow: chatMessages.fileTypeWorkflow,
};

/** Single canonical MIME classifier projected to ArtifactFileKind and FileCardKind. */
function classifyMediaType(
  mediaType: string | undefined,
): MediaTypeClassification | undefined {
  if (!mediaType) return undefined;
  const normalized = mediaType.toLowerCase().split(";", 1)[0]?.trim() ?? "";
  if (!normalized || normalized === "application/octet-stream") {
    return undefined;
  }
  if (normalized === "application/pdf") {
    return { artifact: "pdf", card: "pdf" };
  }
  if (
    normalized.includes("wordprocessing") ||
    normalized === "application/msword" ||
    normalized === "application/vnd.apple.pages" ||
    normalized === "application/rtf"
  ) {
    return { artifact: "document", card: "word" };
  }
  if (
    normalized === "text/csv" ||
    normalized === "text/tab-separated-values" ||
    normalized === officePreviewMediaTypes.xls ||
    normalized.includes("spreadsheet") ||
    normalized === "application/vnd.apple.numbers"
  ) {
    return { artifact: "spreadsheet", card: "spreadsheet" };
  }
  if (
    normalized.includes("presentation") ||
    normalized.includes("powerpoint") ||
    normalized === "application/vnd.apple.keynote"
  ) {
    return { artifact: "presentation", card: "presentation" };
  }
  if (normalized === "text/html") {
    return { artifact: "html", card: "html" };
  }
  if (
    normalized === "text/markdown" ||
    normalized === "text/x-markdown" ||
    normalized === "application/x-markdown"
  ) {
    return { artifact: "markdown", card: "markdown" };
  }
  if (normalized === "text/plain") {
    return { artifact: undefined, card: "markdown" };
  }
  if (normalized.startsWith("image/")) {
    return { artifact: "image", card: "image" };
  }
  if (normalized.startsWith("audio/")) {
    return { artifact: "audio", card: "audio" };
  }
  if (normalized.startsWith("video/")) {
    return { artifact: "video", card: "video" };
  }
  if (
    normalized === "application/zip" ||
    normalized === "application/gzip" ||
    normalized === "application/x-tar" ||
    normalized === "application/x-7z-compressed" ||
    normalized === "application/vnd.rar" ||
    normalized === "application/x-bzip2" ||
    normalized === "application/x-xz"
  ) {
    return { artifact: "archive", card: "archive" };
  }
  if (
    normalized === "application/json" ||
    normalized === "application/xml" ||
    normalized === "text/xml" ||
    normalized === "application/yaml" ||
    normalized === "text/yaml" ||
    normalized === "application/x-yaml" ||
    normalized === "text/x-yaml" ||
    normalized === "text/javascript" ||
    normalized === "application/javascript" ||
    normalized === "text/css"
  ) {
    return { artifact: undefined, card: "code" };
  }
  return undefined;
}

function isOctetStream(mediaType: string | undefined): boolean {
  const normalized = mediaType?.toLowerCase().split(";", 1)[0]?.trim() ?? "";
  return normalized === "application/octet-stream";
}

export function artifactFileKind(
  filename: string,
  mediaType?: string,
): ArtifactFileKind {
  const realExt = realFileExtension(filename);
  if (!knownExtensions.has(realExt)) {
    const mediaKind = classifyMediaType(mediaType)?.artifact;
    if (mediaKind) return mediaKind;
  }
  const extension = knownExtensions.has(realExt)
    ? realExt
    : isOctetStream(mediaType)
      ? ""
      : fileExtension(filename);
  if (extension === "workflow") return "workflow";
  if (pdfExtensions.has(extension)) return "pdf";
  if (wordExtensions.has(extension)) return "document";
  if (powerpointExtensions.has(extension)) return "presentation";
  if (markdownExtensions.has(extension)) return "markdown";
  if (htmlExtensions.has(extension)) return "html";
  if (spreadsheetExtensions.has(extension)) return "spreadsheet";
  if (imageExtensions.has(extension)) return "image";
  if (audioExtensions.has(extension)) return "audio";
  if (videoExtensions.has(extension)) return "video";
  if (archiveExtensions.has(extension)) return "archive";
  if (codeExtensions.has(extension)) return "code";
  return classifyMediaType(mediaType)?.artifact ?? "document";
}

export function artifactFileTypeLabel(
  filename: string,
  mediaType: string | undefined,
  t: Translate,
) {
  const realExt = realFileExtension(filename);
  if (realExt && !syntheticExtensions.has(realExt)) {
    if (pdfExtensions.has(realExt)) return "PDF";
    if (wordExtensions.has(realExt)) return "Word";
    if (powerpointExtensions.has(realExt)) return "PowerPoint";
    if (realExt === "csv" || realExt === "tsv") return "CSV";
    if (spreadsheetExtensions.has(realExt)) return "Excel";
    if (htmlExtensions.has(realExt)) return "HTML";
    if (markdownExtensions.has(realExt)) return "Markdown";
    if (textExtensions.has(realExt)) return t(chatMessages.fileTypeText);
    if (scriptExtensions.has(realExt)) return t(chatMessages.fileTypeScript);
    if (audioExtensions.has(realExt)) return realExt.toUpperCase();
    if (videoExtensions.has(realExt)) return realExt.toUpperCase();
    if (imageExtensions.has(realExt)) {
      return realExt === "jpeg" ? "JPG" : realExt.toUpperCase();
    }
    if (archiveExtensions.has(realExt)) {
      if (/\.tar\.(gz|bz2|xz)$/i.test(filename.trim())) return "TAR";
      return realExt === "gzip" ? "GZ" : realExt.toUpperCase();
    }
    if (codeExtensions.has(realExt)) {
      return realExt === "mermaid" ? "MMD" : realExt.toUpperCase();
    }
  }

  const extension = isOctetStream(mediaType) ? "" : fileExtension(filename);
  if (extension === "doc" || extension === "docx") return "Word";
  if (extension === "csv" || extension === "tsv") return "CSV";
  if (textExtensions.has(extension)) return t(chatMessages.fileTypeText);
  const label = fileKindLabels[artifactFileKind(filename, mediaType)];
  return typeof label === "string" ? label : t(label);
}

/** "Markdown · 12 KB", or just the type when the size is unknown. */
export function fileItemDetail(typeLabel: string, sizeBytes?: number) {
  return sizeBytes ? `${typeLabel} · ${formatBytes(sizeBytes)}` : typeLabel;
}

function realFileExtension(filename: string): string {
  const trimmed = filename.trim().replace(/\.+$/u, "");
  const dot = trimmed.lastIndexOf(".");
  if (dot <= 0) return "";
  const candidate = trimmed.slice(dot + 1).toLowerCase();
  return validExtensionPattern.test(candidate) ? candidate : "";
}

function fileExtension(filename: string) {
  const realExt = realFileExtension(filename);
  if (realExt && knownExtensions.has(realExt)) {
    return realExt;
  }

  for (const token of filename.toLowerCase().split(/[^a-z0-9]+/u)) {
    if (knownExtensions.has(token) && !dotOnlyExtensions.has(token)) {
      return token;
    }
  }
  return "";
}

/**
 * Resolves the 12-kind visual card taxonomy for chat file attachment cards
 * (`MessageFileItem` + `FileCoverArt`), strictly using real dot extensions and
 * authoritative media types so extensionless names like `key` or `md` stay generic.
 */
export function resolveFileCardKind(
  filename: string,
  mediaType?: string,
  explicitKind?: ArtifactFileKind,
): FileCardKind {
  const realExt = realFileExtension(filename);
  if (realExt && !syntheticExtensions.has(realExt)) {
    if (pdfExtensions.has(realExt)) return "pdf";
    if (wordExtensions.has(realExt)) return "word";
    if (spreadsheetExtensions.has(realExt)) return "spreadsheet";
    if (powerpointExtensions.has(realExt)) return "presentation";
    if (markdownExtensions.has(realExt) || textExtensions.has(realExt)) {
      return "markdown";
    }
    if (htmlExtensions.has(realExt)) return "html";
    if (archiveExtensions.has(realExt)) return "archive";
    if (videoExtensions.has(realExt)) return "video";
    if (imageExtensions.has(realExt)) return "image";
    if (audioExtensions.has(realExt)) return "audio";
    if (scriptExtensions.has(realExt)) return "generic";
    if (codeExtensions.has(realExt)) return "code";
  }

  const fromMedia = classifyMediaType(mediaType)?.card;
  if (fromMedia) return fromMedia;

  if (explicitKind) {
    if (explicitKind === "document" || explicitKind === "workflow") {
      return "generic";
    }
    return explicitKind;
  }

  return "generic";
}

const extensionBadgeAliases: Record<string, string> = {
  command: "CMD",
  gzip: "GZ",
  htm: "HTML",
  javascript: "JS",
  jpeg: "JPG",
  markdown: "MD",
  mermaid: "MMD",
  numbers: "NUM",
  pages: "DOC",
  plain_text: "TXT",
  python: "PY",
  shell: "SH",
  swift: "SWFT",
  typescript: "TS",
};

/**
 * Returns a crisp uppercase extension badge (1–4 chars) for the miniature
 * carrier artwork on chat file cards.
 */
export function resolveFileExtensionBadge(
  filename: string,
  cardKind: FileCardKind,
  mediaType?: string,
): string {
  const trimmed = filename.trim().replace(/\.+$/u, "");
  if (/\.tar\.(gz|bz2|xz)$/i.test(trimmed)) return "TAR";

  const realExt = realFileExtension(trimmed);
  if (realExt && !syntheticExtensions.has(realExt)) {
    const alias = extensionBadgeAliases[realExt];
    if (alias) return alias;
    if (/^[a-z0-9]{1,4}$/u.test(realExt)) return realExt.toUpperCase();
    const cleaned = realExt.replace(/[^a-z0-9]/gu, "");
    if (cleaned) return cleaned.slice(0, 4).toUpperCase();
  }

  const normalized = mediaType?.toLowerCase().split(";", 1)[0]?.trim() ?? "";
  switch (cardKind) {
    case "pdf":
      return "PDF";
    case "word":
      return normalized === "application/msword" ? "DOC" : "DOCX";
    case "spreadsheet":
      if (normalized === "text/csv") return "CSV";
      if (normalized === "text/tab-separated-values") return "TSV";
      if (normalized === officePreviewMediaTypes.xls) return "XLS";
      return "XLSX";
    case "presentation":
      if (normalized === "application/vnd.apple.keynote") return "KEY";
      if (normalized === "application/vnd.ms-powerpoint") return "PPT";
      return "PPTX";
    case "markdown":
      return normalized === "text/plain" ? "TXT" : "MD";
    case "code":
      if (normalized === "application/json") return "JSON";
      if (normalized === "application/xml" || normalized === "text/xml") {
        return "XML";
      }
      if (normalized.includes("yaml")) return "YAML";
      if (normalized.includes("javascript")) return "JS";
      if (normalized === "text/css") return "CSS";
      return "CODE";
    case "html":
      return "HTML";
    case "archive":
      if (normalized === "application/x-tar") return "TAR";
      if (normalized === "application/gzip") return "GZ";
      return "ZIP";
    case "video":
      if (normalized === "video/mp4") return "MP4";
      if (normalized === "video/quicktime") return "MOV";
      if (normalized === "video/webm") return "WEBM";
      return "VID";
    case "image":
      if (normalized === "image/svg+xml") return "SVG";
      if (normalized === "image/png") return "PNG";
      if (normalized === "image/jpeg") return "JPG";
      if (normalized === "image/webp") return "WEBP";
      return "IMG";
    case "audio":
      if (normalized === "audio/mpeg") return "MP3";
      if (normalized === "audio/mp4" || normalized === "audio/x-m4a") {
        return "M4A";
      }
      if (normalized === "audio/wav" || normalized === "audio/x-wav") {
        return "WAV";
      }
      if (normalized === "audio/opus") return "OPUS";
      if (normalized === "audio/ogg") return "OGG";
      if (normalized === "audio/flac" || normalized === "audio/x-flac") {
        return "FLAC";
      }
      if (normalized === "audio/aac") return "AAC";
      return "AUD";
    case "generic":
      return "FILE";
  }
}

export type WorkspaceFileIconKind =
  | "archive"
  | "audio"
  | "code"
  | "document"
  | "image"
  | "pdf"
  | "presentation"
  | "spreadsheet"
  | "video"
  | "word";

/** Presentation icon kind shared by file list icons and workspace tables. */
export function resolveWorkspaceFileIconKind(
  filename: string,
  mediaType?: string,
  explicitKind?: ArtifactFileKind,
): WorkspaceFileIconKind {
  if (/\.(doc|docx)$/i.test(filename)) return "word";
  if (/\.(aiff|aif)$/i.test(filename)) return "audio";
  if (/\.(3gp|rmvb)$/i.test(filename)) return "video";
  const kind = explicitKind ?? artifactFileKind(filename, mediaType);
  if (kind === "markdown" || kind === "html") return "code";
  return kind === "workflow" ? "document" : kind;
}

/** Whether a file is an Excel spreadsheet (.xls / .xlsx) by extension or MIME. */
export function isExcelFile(filename: string, mediaType?: string): boolean {
  const extension = getOfficePreviewExtension(filename);
  if (extension) return extension === "xls" || extension === "xlsx";
  const mime = mediaType?.toLowerCase().split(";", 1)[0]?.trim();
  return (
    mime === officePreviewMediaTypes.xls ||
    mime === officePreviewMediaTypes.xlsx
  );
}
