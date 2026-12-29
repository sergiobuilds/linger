import { type Context, Hono } from "hono";
import { isRecord } from "@linger/service-kit";
import { isLocalModelId } from "@linger/service-kit/local-model-id";
import {
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  type LocalComputerManagement,
} from "../../runner-gateway/local-computer-management.js";
import { LocalModelImportError } from "../../runner-gateway/runner-local-models-import.js";
import {
  LocalComputerHttpError,
  type LocalComputerHttpStatus,
} from "./local-computer-http.js";

export interface LocalComputerImportRouteHandlers {
  discoverLocalComputerImportModels(
    context: Context,
  ): Promise<Response> | Response;
  importLocalComputerModel(context: Context): Promise<Response> | Response;
  relinkLocalComputerModel(context: Context): Promise<Response> | Response;
  manageLocalComputerImportScanRoots(
    context: Context,
  ): Promise<Response> | Response;
}

export function createLocalComputerImportRouteHandlers(options: {
  readonly localComputerManagement: LocalComputerManagement | undefined;
  readonly pathId: (context: Context, name: string) => string;
  readonly readJsonBody: (
    context: Context,
    maxBodyBytes?: number,
  ) => Promise<unknown>;
}): LocalComputerImportRouteHandlers {
  return {
    discoverLocalComputerImportModels: async (context) => {
      const management = requireLocalImportManagement(
        options.localComputerManagement,
      );
      if (!management.discoverLocalModels) {
        throw new LocalComputerHttpError(
          503,
          "LOCAL_MODELS_SERVICE_UNAVAILABLE",
          "Local model import is unavailable",
        );
      }
      const body = parseLocalImportDiscoverBody(
        await options.readJsonBody(context),
      );
      try {
        const response = await management.discoverLocalModels({
          tenantId: options.pathId(context, "tenantId"),
          ownerActorId: options.pathId(context, "ownerActorId"),
          computerId: options.pathId(context, "computerId"),
          ...body,
          signal: context.req.raw.signal,
        });
        return writeNoStoreJson(context, response);
      } catch (error) {
        throw localModelsImportRequestError(error);
      }
    },
    importLocalComputerModel: async (context) => {
      const management = requireLocalImportManagement(
        options.localComputerManagement,
      );
      if (!management.importLocalModel) {
        throw new LocalComputerHttpError(
          503,
          "LOCAL_MODELS_SERVICE_UNAVAILABLE",
          "Local model import is unavailable",
        );
      }
      const body = parseLocalImportRegisterBody(
        await options.readJsonBody(context),
      );
      try {
        const response = await management.importLocalModel({
          tenantId: options.pathId(context, "tenantId"),
          ownerActorId: options.pathId(context, "ownerActorId"),
          computerId: options.pathId(context, "computerId"),
          ...body,
          signal: context.req.raw.signal,
        });
        return writeNoStoreJson(context, response);
      } catch (error) {
        throw localModelsImportRequestError(error);
      }
    },
    relinkLocalComputerModel: async (context) => {
      const management = requireLocalImportManagement(
        options.localComputerManagement,
      );
      if (!management.relinkLocalModel) {
        throw new LocalComputerHttpError(
          503,
          "LOCAL_MODELS_SERVICE_UNAVAILABLE",
          "Local model import is unavailable",
        );
      }
      const body = parseLocalImportRelinkBody(
        await options.readJsonBody(context),
      );
      try {
        const response = await management.relinkLocalModel({
          tenantId: options.pathId(context, "tenantId"),
          ownerActorId: options.pathId(context, "ownerActorId"),
          computerId: options.pathId(context, "computerId"),
          ...body,
          signal: context.req.raw.signal,
        });
        return writeNoStoreJson(context, response);
      } catch (error) {
        throw localModelsImportRequestError(error);
      }
    },
    manageLocalComputerImportScanRoots: async (context) => {
      const management = requireLocalImportManagement(
        options.localComputerManagement,
      );
      if (!management.manageLocalModelScanRoots) {
        throw new LocalComputerHttpError(
          503,
          "LOCAL_MODELS_SERVICE_UNAVAILABLE",
          "Local model import is unavailable",
        );
      }
      const body = parseLocalImportScanRootsBody(
        await options.readJsonBody(context),
      );
      try {
        const response = await management.manageLocalModelScanRoots({
          tenantId: options.pathId(context, "tenantId"),
          ownerActorId: options.pathId(context, "ownerActorId"),
          computerId: options.pathId(context, "computerId"),
          ...body,
          signal: context.req.raw.signal,
        });
        return writeNoStoreJson(context, response);
      } catch (error) {
        throw localModelsImportRequestError(error);
      }
    },
  };
}

export function registerLocalComputerImportRoutes(
  app: Hono,
  handlers: LocalComputerImportRouteHandlers,
): void {
  const basePath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/local-models/local-import";
  app.post(`${basePath}/discover`, handlers.discoverLocalComputerImportModels);
  app.all(`${basePath}/discover`, (context) =>
    methodNotAllowed(context, "POST"),
  );
  app.post(`${basePath}/import`, handlers.importLocalComputerModel);
  app.all(`${basePath}/import`, (context) => methodNotAllowed(context, "POST"));
  app.post(`${basePath}/relink`, handlers.relinkLocalComputerModel);
  app.all(`${basePath}/relink`, (context) => methodNotAllowed(context, "POST"));
  app.post(`${basePath}/roots`, handlers.manageLocalComputerImportScanRoots);
  app.all(`${basePath}/roots`, (context) => methodNotAllowed(context, "POST"));
}

function requireLocalImportManagement(
  management: LocalComputerManagement | undefined,
): LocalComputerManagement {
  if (!management) {
    throw new LocalComputerHttpError(
      503,
      "local_computer_unavailable",
      "Local Computer management is unavailable",
    );
  }
  return management;
}

function writeNoStoreJson(context: Context, value: unknown): Response {
  context.header("cache-control", "no-store");
  context.status(200);
  return context.json(value);
}

function methodNotAllowed(context: Context, allow: string): Response {
  context.header("allow", allow);
  throw new LocalComputerHttpError(
    405,
    "method_not_allowed",
    "Method not allowed",
  );
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isBoundedLocalImportString(
  value: unknown,
  maxLength: number,
): value is string {
  return (
    typeof value === "string" &&
    value.trim().length >= 1 &&
    value.length <= maxLength &&
    !hasControlChars(value)
  );
}

function parseLocalImportDiscoverBody(body: unknown) {
  if (!isRecord(body)) {
    throw new LocalComputerHttpError(
      400,
      "invalid_request",
      "Discovery payload must be a JSON object",
    );
  }
  const rawMode = body.mode;
  let mode: "auto" | "directory" | "file" | undefined;
  if (rawMode !== undefined) {
    if (rawMode !== "auto" && rawMode !== "directory" && rawMode !== "file") {
      throw new LocalComputerHttpError(
        400,
        "invalid_request",
        "mode must be auto, directory, or file",
      );
    }
    mode = rawMode;
  }
  const path = body.path;
  if (path !== undefined && !isBoundedLocalImportString(path, 4096)) {
    throw new LocalComputerHttpError(400, "invalid_request", "path is invalid");
  }
  let paths: string[] | undefined;
  if (body.paths !== undefined) {
    if (
      !Array.isArray(body.paths) ||
      body.paths.length > 32 ||
      !body.paths.every((item) => isBoundedLocalImportString(item, 4096))
    ) {
      throw new LocalComputerHttpError(
        400,
        "invalid_request",
        "paths must be an array of at most 32 valid paths",
      );
    }
    paths = body.paths;
  }
  if (
    body.include_tier1 !== undefined &&
    typeof body.include_tier1 !== "boolean"
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_request",
      "include_tier1 must be a boolean",
    );
  }
  if (
    body.include_saved_roots !== undefined &&
    typeof body.include_saved_roots !== "boolean"
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_request",
      "include_saved_roots must be a boolean",
    );
  }
  let sources: string[] | undefined;
  if (body.sources !== undefined) {
    if (
      !Array.isArray(body.sources) ||
      body.sources.length > 16 ||
      !body.sources.every((item) => isBoundedLocalImportString(item, 64))
    ) {
      throw new LocalComputerHttpError(
        400,
        "invalid_request",
        "sources must be an array of at most 16 source identifiers",
      );
    }
    sources = body.sources;
  }
  if (
    body.max_depth !== undefined &&
    (typeof body.max_depth !== "number" ||
      !Number.isInteger(body.max_depth) ||
      body.max_depth < 1 ||
      body.max_depth > 10)
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_request",
      "max_depth must be an integer between 1 and 10",
    );
  }
  return {
    ...(mode !== undefined ? { mode } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(paths !== undefined ? { paths } : {}),
    ...(typeof body.include_tier1 === "boolean"
      ? { includeTier1: body.include_tier1 }
      : {}),
    ...(typeof body.include_saved_roots === "boolean"
      ? { includeSavedRoots: body.include_saved_roots }
      : {}),
    ...(sources !== undefined ? { sources } : {}),
    ...(typeof body.max_depth === "number" ? { maxDepth: body.max_depth } : {}),
  };
}

function parseLocalImportRegisterBody(body: unknown) {
  if (!isRecord(body) || !isBoundedLocalImportString(body.primary_path, 4096)) {
    throw new LocalComputerHttpError(
      400,
      "invalid_request",
      "primary_path is required",
    );
  }
  if (
    body.mmproj_path !== undefined &&
    !isBoundedLocalImportString(body.mmproj_path, 4096)
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_request",
      "mmproj_path is invalid",
    );
  }
  if (
    body.display_name !== undefined &&
    !isBoundedLocalImportString(body.display_name, 120)
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_request",
      "display_name is invalid",
    );
  }
  if (
    body.source_tool !== undefined &&
    !isBoundedLocalImportString(body.source_tool, 64)
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_request",
      "source_tool is invalid",
    );
  }
  if (
    body.source_label !== undefined &&
    !isBoundedLocalImportString(body.source_label, 120)
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_request",
      "source_label is invalid",
    );
  }
  return {
    primaryPath: body.primary_path,
    ...(typeof body.mmproj_path === "string"
      ? { mmprojPath: body.mmproj_path }
      : {}),
    ...(typeof body.display_name === "string"
      ? { displayName: body.display_name }
      : {}),
    ...(typeof body.source_tool === "string"
      ? { sourceTool: body.source_tool }
      : {}),
    ...(typeof body.source_label === "string"
      ? { sourceLabel: body.source_label }
      : {}),
  };
}

function parseLocalImportRelinkBody(body: unknown) {
  if (
    !isRecord(body) ||
    !isLocalModelId(body.model_id) ||
    !isBoundedLocalImportString(body.primary_path, 4096)
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_request",
      "model_id and primary_path are required",
    );
  }
  if (
    body.mmproj_path !== undefined &&
    !isBoundedLocalImportString(body.mmproj_path, 4096)
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_request",
      "mmproj_path is invalid",
    );
  }
  if (
    body.clear_mmproj !== undefined &&
    typeof body.clear_mmproj !== "boolean"
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_request",
      "clear_mmproj must be a boolean",
    );
  }
  return {
    modelId: body.model_id,
    primaryPath: body.primary_path,
    ...(typeof body.mmproj_path === "string"
      ? { mmprojPath: body.mmproj_path }
      : {}),
    ...(typeof body.clear_mmproj === "boolean"
      ? { clearMmproj: body.clear_mmproj }
      : {}),
  };
}

function parseLocalImportScanRootsBody(body: unknown) {
  if (!isRecord(body)) {
    throw new LocalComputerHttpError(
      400,
      "invalid_request",
      "op must be list, add, or remove",
    );
  }
  const rawOp = body.op;
  if (rawOp !== "list" && rawOp !== "add" && rawOp !== "remove") {
    throw new LocalComputerHttpError(
      400,
      "invalid_request",
      "op must be list, add, or remove",
    );
  }
  const op: "list" | "add" | "remove" = rawOp;
  if (op !== "list" && !isBoundedLocalImportString(body.path, 4096)) {
    throw new LocalComputerHttpError(
      400,
      "invalid_request",
      "path is required for add and remove",
    );
  }
  return {
    op,
    ...(typeof body.path === "string" ? { path: body.path } : {}),
  };
}

function localModelsImportRequestError(error: unknown): Error {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "local_computer_not_found",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_IMPORT_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalModelImportError) {
    let status: LocalComputerHttpStatus = 422;
    if (error.code === "LOCAL_IMPORT_TIMEOUT") status = 504;
    else if (error.code === "LOCAL_MODEL_ACTION_FORBIDDEN") status = 403;
    else if (
      error.code === "LOCAL_IMPORT_UNSUPPORTED" ||
      error.code === "INVALID_STATE" ||
      error.code === "JOB_RUNNING" ||
      error.code === "MODEL_UNKNOWN"
    )
      status = 409;
    else if (error.code === "LOCAL_IMPORT_FAILED") status = 502;
    return new LocalComputerHttpError(status, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("Local model import operation failed");
}
