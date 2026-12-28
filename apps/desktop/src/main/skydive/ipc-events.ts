import type {
  SkydivePermissionAction,
  SkydivePermissionName,
  SkydivePermissionsStatus,
} from "../../shared/api.js";
import type { Logger } from "../log.js";
import type { HostIpcStatusFromChild } from "./ipc-client.js";
import {
  applyChildPermissionsUpdate,
  extractPermissionBlockedUpdate,
} from "./types.js";

export interface SkydiveIpcEventSink {
  readonly log: Logger | undefined;
  readonly hasRelaunchHost: boolean;
  readonly relaunchHost: () => void;
  readonly onStatusChanged: (status: HostIpcStatusFromChild) => void;
  readonly onRelaunchRequested: () => void;
  readonly onPermissionBlocked: (
    permissions: SkydivePermissionsStatus | undefined,
    prompt?: {
      readonly permission: SkydivePermissionName;
      readonly action: SkydivePermissionAction;
    },
  ) => void;
  readonly onHybridEvent?: (event: string, data: unknown) => void;
}

export function routeSkydiveIpcEvent(
  event: string,
  data: unknown,
  sink: SkydiveIpcEventSink,
): void {
  if (event === "event.status_changed" && data) {
    sink.onStatusChanged(data as HostIpcStatusFromChild);
    return;
  }
  if (event === "event.relaunch_requested") {
    sink.log?.info("skydive.thin_host.relaunch_requested", { detail: data });
    if (sink.hasRelaunchHost) {
      sink.relaunchHost();
    } else {
      sink.onRelaunchRequested();
    }
    return;
  }
  if (
    event === "event.global_brake" ||
    event === "event.request_foreground_lease" ||
    event === "event.delegate_background_task"
  ) {
    sink.onHybridEvent?.(event, data);
    return;
  }
  if (event === "event.permission_blocked" && data) {
    sink.log?.warn("skydive.thin_host.permission_blocked", { detail: data });
    const update = extractPermissionBlockedUpdate(data);
    sink.onPermissionBlocked(
      update.permissions,
      update.promptPermission && update.promptAction
        ? {
            permission: update.promptPermission,
            action: update.promptAction,
          }
        : undefined,
    );
  }
}

export { applyChildPermissionsUpdate };
