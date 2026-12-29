import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { EventEmitter } =
    require("node:events") as typeof import("node:events");
  /* eslint-enable @typescript-eslint/no-require-imports */

  const windows: MockBrowserWindow[] = [];
  const ipcHandlers = new Map<
    string,
    (event: unknown, ...args: unknown[]) => unknown
  >();

  class MockWebContents extends EventEmitter {
    destroyed = false;
    readonly send = vi.fn();
    readonly setWindowOpenHandler = vi.fn();
    isDestroyed(): boolean {
      return this.destroyed;
    }
  }

  class MockBrowserWindow extends EventEmitter {
    readonly webContents = new MockWebContents();
    destroyed = false;
    visible = false;
    readonly show = vi.fn(() => {
      this.visible = true;
      this.emit("show");
    });
    readonly showInactive = vi.fn(() => {
      this.visible = true;
      this.emit("show");
    });
    readonly focus = vi.fn();
    readonly close = vi.fn(() => {
      this.destroyed = true;
      this.visible = false;
      this.emit("closed");
    });
    readonly destroy = vi.fn(() => {
      this.destroyed = true;
      this.visible = false;
    });
    readonly loadURL = vi.fn(async () => {});
    isDestroyed(): boolean {
      return this.destroyed;
    }
    isVisible(): boolean {
      return this.visible;
    }
    constructor() {
      super();
      windows.push(this);
    }
  }

  const cookies = new EventEmitter();
  const partitionSession = {
    protocol: {
      handle: vi.fn(),
      unhandle: vi.fn(),
    },
  };
  const openExternal = vi.fn(async () => {});

  return {
    windows,
    ipcHandlers,
    MockBrowserWindow,
    MockWebContents,
    cookies,
    partitionSession,
    openExternal,
  };
});

vi.mock("electron", () => ({
  BrowserWindow: state.MockBrowserWindow,
  Notification: class {
    static isSupported(): boolean {
      return false;
    }
  },
  clipboard: { readText: vi.fn(() => ""), writeText: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: {
    handle: vi.fn(
      (
        channel: string,
        handler: (event: unknown, ...args: unknown[]) => unknown,
      ) => {
        state.ipcHandlers.set(channel, handler);
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      state.ipcHandlers.delete(channel);
    }),
  },
  nativeImage: {
    createFromBuffer: vi.fn(() => ({})),
  },
  session: {
    defaultSession: { cookies: state.cookies },
    fromPartition: vi.fn(() => state.partitionSession),
  },
  shell: {
    openExternal: state.openExternal,
    showItemInFolder: vi.fn(),
  },
}));

vi.mock("../../resources/icon.png", () => ({
  default: new Uint8Array([1, 2]),
}));
vi.mock("../../resources/logo-horizontal.png", () => ({
  default: new Uint8Array([1, 2]),
}));
vi.mock("../../resources/brand/codex.png", () => ({
  default: new Uint8Array([1, 2]),
}));
vi.mock("../../resources/welcome-scene.png", () => ({
  default: new Uint8Array([1, 2]),
}));
vi.mock(
  "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2",
  () => ({
    default: new Uint8Array([1, 2]),
  }),
);
vi.mock("../shell/messages.html", () => ({
  default: "<script>/* messages */</script>",
}));
vi.mock("../shell/setup.html", () => ({
  default: '<html lang="en"><script>/* setup */</script></html>',
}));

import {
  NVIDIA_DRIVER_DOWNLOAD_URL,
  SETUP_IPC,
  type SetupState,
} from "../shared/setup.js";
import { ConfigStore } from "./config.js";
import { LanguageModule } from "./language.js";
import type { LocalServerStatus } from "./local-server.js";
import { MacPermissions } from "./mac-permissions.js";
import { EventBus, ModuleHost, type Module } from "./modules.js";
import { SetupWindowModule } from "./setup-window.js";
import { silentLog, stubModule, tempDirectory } from "./test-support.js";

const SETUP_URL = "app://setup/";

async function createSetupFixture(options: { show?: boolean } = {}) {
  const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
  const refreshLocationSpace = vi.fn(async () => {});
  const beginSetup = vi.fn(async () => {});
  const recheck = vi.fn();
  const account = vi.fn(async () => undefined);
  const setupRuntimes = {
    check: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
    signedIn: vi.fn(() => ["codex"]),
  };
  const signedIn = vi.fn(async () => false);
  const enroll = vi.fn(async () => {});
  const loginItemGet = vi.fn(() => false);
  const loginItemSet = vi.fn();
  const setAlwaysOn = vi.fn();
  const showMainWindow = vi.fn();
  const openFromSetup = vi.fn(async () => {});
  const setServer = vi.fn(() => true);
  const permissions = new MacPermissions({
    home: tempDirectory(),
    asked: () => [],
    markAsked: () => {},
    probes: {
      openFile: async () => {},
      listDirectory: async () => {},
      appleScript: async () => "",
    },
  });
  const permissionStatuses = vi
    .spyOn(permissions, "statuses")
    .mockResolvedValue({
      "full-disk": "unknown",
      folders: "unknown",
      automation: "unknown",
    });
  const permissionRequest = vi
    .spyOn(permissions, "request")
    .mockResolvedValue(undefined);

  const defaultStatus = (): LocalServerStatus => ({
    available: true,
    phase: "idle",
    message: "",
    steps: ["prepare", "services", "connect", "agents"],
    step: "prepare",
    progress: 0,
    attempt: 0,
    localModels: { state: "unchecked" },
    location: { path: "/tmp/linger", custom: false },
    keys: { composio: false },
  });

  const localServer: Module = {
    name: "LocalServer",
    dependsOn: ["WindowManager", "Enrollment"],
    start: async () => {},
    stop: async () => {},
    ...({
      refreshLocationSpace,
      beginSetup,
      recheck,
      account,
      cancelPrestage: vi.fn(),
      setupRuntimes: () => setupRuntimes,
      status: defaultStatus,
    } as Record<string, unknown>),
  };

  const setup = new SetupWindowModule({
    preload: "/preload/setup.cjs",
    version: "0.16.20",
    defaultDisplayName: "Desk",
    show: options.show ?? true,
    loginItem: { get: loginItemGet, set: loginItemSet },
    permissions,
  });

  const host = new ModuleHost(
    [
      stubModule("Config"),
      new LanguageModule({ systemLanguages: () => ["en-US"] }),
      {
        ...stubModule("Diagnostics"),
        ...({
          uploadUrl: () => undefined,
          sender: { state: () => ({ phase: "idle" }), cancel: vi.fn() },
        } as Record<string, unknown>),
      },
      {
        ...stubModule("Enrollment"),
        ...({ signedIn, enroll } as Record<string, unknown>),
      },
      {
        ...stubModule("PowerGuard"),
        ...({
          alwaysOn: () => false,
          setAlwaysOn,
        } as Record<string, unknown>),
      },
      {
        ...stubModule("WindowManager"),
        ...({
          show: showMainWindow,
          openFromSetup,
          setServer,
          window: () => undefined,
        } as Record<string, unknown>),
      },
      stubModule("WorkspaceGrants"),
      localServer,
      setup,
    ],
    {
      config,
      log: silentLog,
      bus: new EventBus(),
    },
  );

  await host.start();

  const assertNoPrivilegedSideEffects = (): void => {
    expect(refreshLocationSpace).not.toHaveBeenCalled();
    expect(beginSetup).not.toHaveBeenCalled();
    expect(recheck).not.toHaveBeenCalled();
    expect(account).not.toHaveBeenCalled();
    expect(signedIn).not.toHaveBeenCalled();
    expect(enroll).not.toHaveBeenCalled();
    expect(loginItemSet).not.toHaveBeenCalled();
    expect(setAlwaysOn).not.toHaveBeenCalled();
    expect(showMainWindow).not.toHaveBeenCalled();
    expect(openFromSetup).not.toHaveBeenCalled();
    expect(setServer).not.toHaveBeenCalled();
    expect(permissionStatuses).not.toHaveBeenCalled();
    expect(permissionRequest).not.toHaveBeenCalled();
    expect(state.openExternal).not.toHaveBeenCalled();
  };

  return {
    host,
    setup,
    refreshLocationSpace,
    beginSetup,
    recheck,
    signedIn,
    loginItemSet,
    permissionStatuses,
    assertNoPrivilegedSideEffects,
  };
}

describe("SetupWindowModule privileged IPC origin guard", () => {
  const activeHosts: ModuleHost[] = [];

  beforeEach(() => {
    state.windows.length = 0;
    state.ipcHandlers.clear();
    state.openExternal.mockClear();
  });

  afterEach(async () => {
    while (activeHosts.length > 0) {
      await activeHosts.pop()!.stop("quit");
    }
  });

  it("rejects SETUP_IPC.state when event.sender is a different webContents", async () => {
    const fixture = await createSetupFixture();
    activeHosts.push(fixture.host);
    const foreignSender = new state.MockWebContents();
    const stateHandler = state.ipcHandlers.get(SETUP_IPC.state)!;

    await expect(
      stateHandler({
        sender: foreignSender,
        senderFrame: { url: SETUP_URL },
      }),
    ).rejects.toThrow(/^Not allowed$/);
    fixture.assertNoPrivilegedSideEffects();
  });

  it.each([
    "https://evil.example/",
    "https://evil.example/app://setup/",
    "app://offline/",
    "app://shell/titlebar",
    "app://setup.evil.example/",
    "",
  ])(
    "rejects SETUP_IPC.state when event.senderFrame url is untrusted (%s)",
    async (untrustedUrl) => {
      const fixture = await createSetupFixture();
      activeHosts.push(fixture.host);
      const window = state.windows[0]!;
      const stateHandler = state.ipcHandlers.get(SETUP_IPC.state)!;

      await expect(
        stateHandler({
          sender: window.webContents,
          senderFrame: { url: untrustedUrl },
        }),
      ).rejects.toThrow(/^Not allowed$/);
      fixture.assertNoPrivilegedSideEffects();
    },
  );

  it.each([undefined, null])(
    "rejects SETUP_IPC.state when event.senderFrame is %s",
    async (senderFrame) => {
      const fixture = await createSetupFixture();
      activeHosts.push(fixture.host);
      const window = state.windows[0]!;
      const stateHandler = state.ipcHandlers.get(SETUP_IPC.state)!;

      await expect(
        stateHandler({
          sender: window.webContents,
          senderFrame,
        }),
      ).rejects.toThrow(/^Not allowed$/);
      fixture.assertNoPrivilegedSideEffects();
    },
  );

  it("rejects SETUP_IPC.state when no setup window is open", async () => {
    const fixture = await createSetupFixture({ show: false });
    activeHosts.push(fixture.host);
    const foreignSender = new state.MockWebContents();
    const stateHandler = state.ipcHandlers.get(SETUP_IPC.state)!;

    await expect(
      stateHandler({
        sender: foreignSender,
        senderFrame: { url: SETUP_URL },
      }),
    ).rejects.toThrow(/^Not allowed$/);
    fixture.assertNoPrivilegedSideEffects();
  });

  it("rejects SETUP_IPC.run when event.sender is a different webContents", async () => {
    const fixture = await createSetupFixture();
    activeHosts.push(fixture.host);
    const foreignSender = new state.MockWebContents();
    const runHandler = state.ipcHandlers.get(SETUP_IPC.run)!;

    await expect(
      runHandler(
        {
          sender: foreignSender,
          senderFrame: { url: SETUP_URL },
        },
        { op: "local.start", runtime: "recommended" },
      ),
    ).rejects.toThrow(/^Not allowed$/);
    await expect(
      runHandler(
        {
          sender: foreignSender,
          senderFrame: { url: SETUP_URL },
        },
        { op: "external.open", url: NVIDIA_DRIVER_DOWNLOAD_URL },
      ),
    ).rejects.toThrow(/^Not allowed$/);
    fixture.assertNoPrivilegedSideEffects();
  });

  it.each([
    "https://evil.example/",
    "app://offline/",
    "app://setup.evil.example/",
    "",
  ])(
    "rejects SETUP_IPC.run when event.senderFrame url is untrusted (%s)",
    async (untrustedUrl) => {
      const fixture = await createSetupFixture();
      activeHosts.push(fixture.host);
      const window = state.windows[0]!;
      const runHandler = state.ipcHandlers.get(SETUP_IPC.run)!;

      await expect(
        runHandler(
          {
            sender: window.webContents,
            senderFrame: { url: untrustedUrl },
          },
          { op: "open-at-login.set", on: true },
        ),
      ).rejects.toThrow(/^Not allowed$/);
      await expect(
        runHandler(
          {
            sender: window.webContents,
            senderFrame: { url: untrustedUrl },
          },
          { op: "local.recheck" },
        ),
      ).rejects.toThrow(/^Not allowed$/);
      fixture.assertNoPrivilegedSideEffects();
    },
  );

  it.each([undefined, null])(
    "rejects SETUP_IPC.run when event.senderFrame is %s",
    async (senderFrame) => {
      const fixture = await createSetupFixture();
      activeHosts.push(fixture.host);
      const window = state.windows[0]!;
      const runHandler = state.ipcHandlers.get(SETUP_IPC.run)!;

      await expect(
        runHandler(
          {
            sender: window.webContents,
            senderFrame,
          },
          { op: "local.start", runtime: "recommended" },
        ),
      ).rejects.toThrow(/^Not allowed$/);
      fixture.assertNoPrivilegedSideEffects();
    },
  );

  it("accepts SETUP_IPC.state and SETUP_IPC.run from the setup window and setup origin", async () => {
    const fixture = await createSetupFixture();
    activeHosts.push(fixture.host);
    const window = state.windows[0]!;
    const validEvent = {
      sender: window.webContents,
      senderFrame: { url: SETUP_URL },
    };

    const stateHandler = state.ipcHandlers.get(SETUP_IPC.state)!;
    const setupState = (await stateHandler(validEvent)) as SetupState;
    expect(setupState.version).toBe("0.16.20");
    expect(fixture.refreshLocationSpace).toHaveBeenCalledOnce();
    expect(fixture.signedIn).toHaveBeenCalledOnce();
    expect(fixture.permissionStatuses).toHaveBeenCalledOnce();

    const runHandler = state.ipcHandlers.get(SETUP_IPC.run)!;
    await runHandler(validEvent, { op: "open-at-login.set", on: true });
    expect(fixture.loginItemSet).toHaveBeenCalledWith(true);

    await runHandler(validEvent, {
      op: "local.start",
      runtime: "recommended",
    });
    expect(fixture.beginSetup).toHaveBeenCalledOnce();
  });
});
