import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { EventEmitter } =
    require("node:events") as typeof import("node:events");
  /* eslint-enable @typescript-eslint/no-require-imports */

  const windows: MockBaseWindow[] = [];
  const views: MockWebContentsView[] = [];
  const handleHandlers = new Map<
    string,
    (event: unknown, ...args: unknown[]) => unknown
  >();
  const onHandlers = new Map<
    string,
    (event: unknown, ...args: unknown[]) => unknown
  >();

  class MockWebContents extends EventEmitter {
    readonly id = 1;
    readonly mainFrame = {};
    readonly navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => {},
      goForward: () => {},
    };
    url = "";
    loading = false;
    focused = false;
    destroyed = false;
    readonly loadURL = vi.fn(async (nextUrl: string) => {
      this.url = nextUrl;
      this.loading = true;
    });
    readonly reload = vi.fn();
    readonly focus = vi.fn();
    readonly send = vi.fn();
    readonly executeJavaScript = vi.fn(async () => undefined);
    readonly close = vi.fn(() => {
      this.destroyed = true;
    });
    readonly setWindowOpenHandler = vi.fn();
    readonly setBackgroundThrottling = vi.fn();
    readonly copyImageAt = vi.fn();
    readonly downloadURL = vi.fn();
    readonly session = new EventEmitter();
    getURL(): string {
      return this.url;
    }
    isLoading(): boolean {
      return this.loading;
    }
    isFocused(): boolean {
      return this.focused;
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
  }

  class MockWebContentsView {
    readonly webContents = new MockWebContents();
    readonly setBackgroundColor = vi.fn();
    readonly setBounds = vi.fn();
    readonly setVisible = vi.fn();
    constructor() {
      views.push(this);
    }
  }

  class MockContentView extends EventEmitter {
    readonly addChildView = vi.fn();
    readonly #owner: () => { width: number; height: number };

    constructor(owner: () => { width: number; height: number }) {
      super();
      this.#owner = owner;
    }

    getBounds(): { x: number; y: number; width: number; height: number } {
      const { width, height } = this.#owner();
      return { x: 0, y: 0, width, height };
    }
  }

  class MockBaseWindow extends EventEmitter {
    readonly contentView: MockContentView;
    readonly show = vi.fn(() => {
      this.visible = true;
    });
    readonly showInactive = vi.fn(() => {
      this.visible = true;
    });
    readonly hide = vi.fn(() => {
      this.visible = false;
    });
    readonly focus = vi.fn();
    readonly restore = vi.fn(() => {
      this.minimized = false;
    });
    readonly minimize = vi.fn(() => {
      this.minimized = true;
    });
    readonly maximize = vi.fn(() => {
      this.maximized = true;
    });
    readonly unmaximize = vi.fn(() => {
      this.maximized = false;
    });
    readonly close = vi.fn();
    readonly destroy = vi.fn(() => {
      this.destroyed = true;
    });
    readonly setBounds = vi.fn();
    readonly getBounds = () => ({ ...this.bounds });
    readonly getContentBounds = () => ({
      width: this.bounds.width,
      height: this.bounds.height,
    });
    readonly getNormalBounds = () => ({ ...this.bounds });
    readonly isMinimized = () => this.minimized;
    readonly isMaximized = () => this.maximized;
    readonly isFullScreen = () => false;
    readonly isVisible = () => this.visible;
    readonly isFocused = () => true;
    readonly setWindowButtonVisibility = vi.fn();
    readonly isDestroyed = () => this.destroyed;
    bounds = { x: 0, y: 0, width: 1280, height: 820 };
    minimized = false;
    maximized = false;
    visible = true;
    destroyed = false;

    constructor(options: Record<string, unknown>) {
      super();
      this.contentView = new MockContentView(() => ({
        width: this.bounds.width,
        height: this.bounds.height,
      }));
      this.visible = options.show !== false;
      windows.push(this);
    }
  }

  class MockScreen extends EventEmitter {
    readonly workArea = { x: 0, y: 0, width: 1920, height: 1080 };
    getAllDisplays() {
      return [{ workArea: this.workArea }];
    }
    getPrimaryDisplay() {
      return { workArea: this.workArea };
    }
    getDisplayMatching() {
      return { workArea: this.workArea };
    }
  }

  const mockScreen = new MockScreen();

  return {
    windows,
    views,
    handleHandlers,
    onHandlers,
    screen: mockScreen,
    MockBaseWindow,
    MockWebContents,
    MockWebContentsView,
  };
});

vi.mock("electron", () => ({
  BaseWindow: state.MockBaseWindow,
  Menu: {
    buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })),
  },
  WebContentsView: state.MockWebContentsView,
  app: {
    getPath: vi.fn(() => "/tmp/downloads"),
  },
  clipboard: {
    writeText: vi.fn(),
  },
  ipcMain: {
    handle: vi.fn(
      (
        channel: string,
        handler: (event: unknown, ...args: unknown[]) => unknown,
      ) => {
        state.handleHandlers.set(channel, handler);
      },
    ),
    on: vi.fn(
      (
        channel: string,
        handler: (event: unknown, ...args: unknown[]) => unknown,
      ) => {
        state.onHandlers.set(channel, handler);
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      state.handleHandlers.delete(channel);
    }),
    removeAllListeners: vi.fn((channel: string) => {
      state.onHandlers.delete(channel);
    }),
  },
  nativeImage: {
    createFromBuffer: vi.fn(() => ({})),
  },
  net: {
    fetch: vi.fn(),
  },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn(),
    unhandle: vi.fn(),
  },
  screen: state.screen,
  session: {
    defaultSession: {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      webRequest: { onHeadersReceived: vi.fn() },
    },
  },
  shell: {
    openExternal: vi.fn(async () => {}),
  },
}));

vi.mock("../../resources/icon.png", () => ({
  default: new Uint8Array([1, 2]),
}));
vi.mock(
  "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2",
  () => ({
    default: new Uint8Array([1, 2]),
  }),
);
vi.mock("../shell/offline.html", () => ({
  default: '<html lang="en"><script>/* offline */</script></html>',
}));
vi.mock("../shell/titlebar.html", () => ({
  default: '<html lang="en"><script>/* titlebar */</script></html>',
}));
vi.mock("../shell/messages.html", () => ({
  default: "<script>/* messages */</script>",
}));

import { SHELL_IPC, type ShellCommand } from "../shared/shell.js";
import { ConfigStore } from "./config.js";
import { LanguageModule } from "./language.js";
import { EventBus, ModuleHost, type Module } from "./modules.js";
import { silentLog, stubModule, tempDirectory } from "./test-support.js";
import { WindowManagerModule } from "./window-manager.js";

const ALL_SHELL_COMMANDS: readonly ShellCommand[] = [
  "minimize",
  "maximize",
  "close",
];

async function createWindowManagerFixture() {
  const bus = new EventBus();
  const config = new ConfigStore(path.join(tempDirectory(), "config.json"), {
    serverUrl: "http://localhost:3000",
  });
  const diagnostics: Module = {
    ...stubModule("Diagnostics"),
    ...({ uploadUrl: () => undefined } as Record<string, unknown>),
  };
  const manager = new WindowManagerModule({
    preload: "/preload.cjs",
    shellPreload: "/shell.cjs",
    background: false,
  });
  const host = new ModuleHost(
    [
      stubModule("Config"),
      diagnostics,
      new LanguageModule({ systemLanguages: () => ["en-US"] }),
      manager,
    ],
    {
      config,
      bus,
      log: silentLog,
    },
  );
  await host.start();

  const window = state.windows[0]!;
  const titlebar =
    process.platform === "darwin" ? undefined : state.views[0]!.webContents;
  const content =
    process.platform === "darwin"
      ? state.views[0]!.webContents
      : state.views[1]!.webContents;
  const getState = state.handleHandlers.get(SHELL_IPC.state)!;
  const sendCommand = state.onHandlers.get(SHELL_IPC.command)!;

  return {
    host,
    manager,
    window,
    titlebar,
    content,
    getState,
    sendCommand,
  };
}

describe("WindowManagerModule SHELL_IPC titlebar sender guard", () => {
  const activeHosts: ModuleHost[] = [];
  const originalPlatform = Object.getOwnPropertyDescriptor(
    process,
    "platform",
  )!;

  beforeEach(() => {
    state.windows.length = 0;
    state.views.length = 0;
    state.handleHandlers.clear();
    state.onHandlers.clear();
    state.screen.removeAllListeners();
  });

  afterEach(async () => {
    Object.defineProperty(process, "platform", originalPlatform);
    while (activeHosts.length > 0) {
      await activeHosts.pop()!.stop("quit");
    }
  });

  it("rejects SHELL_IPC.state and ignores SHELL_IPC.command from the main app webContents", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const fixture = await createWindowManagerFixture();
    activeHosts.push(fixture.host);

    expect(() => fixture.getState({ sender: fixture.content })).toThrow(
      /^Not allowed$/,
    );
    for (const command of ALL_SHELL_COMMANDS) {
      expect(
        fixture.sendCommand({ sender: fixture.content }, command),
      ).toBeUndefined();
    }

    // Even if the main content webContents reports a shell URL, sender identity still rejects it.
    fixture.content.url = "app://shell/titlebar";
    expect(() => fixture.getState({ sender: fixture.content })).toThrow(
      /^Not allowed$/,
    );
    for (const command of ALL_SHELL_COMMANDS) {
      expect(
        fixture.sendCommand({ sender: fixture.content }, command),
      ).toBeUndefined();
    }

    expect(fixture.window.minimize).not.toHaveBeenCalled();
    expect(fixture.window.maximize).not.toHaveBeenCalled();
    expect(fixture.window.unmaximize).not.toHaveBeenCalled();
    expect(fixture.window.close).not.toHaveBeenCalled();
  });

  it("rejects SHELL_IPC.state and ignores SHELL_IPC.command from a foreign webContents", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const fixture = await createWindowManagerFixture();
    activeHosts.push(fixture.host);

    const foreignSender = new state.MockWebContents();
    foreignSender.url = "app://shell/titlebar";

    expect(() => fixture.getState({ sender: foreignSender })).toThrow(
      /^Not allowed$/,
    );
    for (const command of ALL_SHELL_COMMANDS) {
      expect(
        fixture.sendCommand({ sender: foreignSender }, command),
      ).toBeUndefined();
    }

    expect(fixture.window.minimize).not.toHaveBeenCalled();
    expect(fixture.window.maximize).not.toHaveBeenCalled();
    expect(fixture.window.unmaximize).not.toHaveBeenCalled();
    expect(fixture.window.close).not.toHaveBeenCalled();
  });

  it.each([
    "https://evil.example/",
    "app://shell.evil.example/titlebar",
    "app://offline/",
    "",
  ])(
    "rejects SHELL_IPC.state and ignores SHELL_IPC.command when titlebar URL is untrusted (%s)",
    async (untrustedUrl) => {
      Object.defineProperty(process, "platform", { value: "linux" });
      const fixture = await createWindowManagerFixture();
      activeHosts.push(fixture.host);

      fixture.titlebar!.url = untrustedUrl;
      expect(() => fixture.getState({ sender: fixture.titlebar })).toThrow(
        /^Not allowed$/,
      );
      for (const command of ALL_SHELL_COMMANDS) {
        expect(
          fixture.sendCommand({ sender: fixture.titlebar }, command),
        ).toBeUndefined();
      }

      expect(fixture.window.minimize).not.toHaveBeenCalled();
      expect(fixture.window.maximize).not.toHaveBeenCalled();
      expect(fixture.window.unmaximize).not.toHaveBeenCalled();
      expect(fixture.window.close).not.toHaveBeenCalled();
    },
  );

  it("rejects SHELL_IPC calls on darwin where no desktop titlebar view exists", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const fixture = await createWindowManagerFixture();
    activeHosts.push(fixture.host);

    expect(fixture.titlebar).toBeUndefined();
    fixture.content.url = "app://shell/titlebar";

    expect(() => fixture.getState({ sender: fixture.content })).toThrow(
      /^Not allowed$/,
    );
    for (const command of ALL_SHELL_COMMANDS) {
      expect(
        fixture.sendCommand({ sender: fixture.content }, command),
      ).toBeUndefined();
    }

    expect(fixture.window.minimize).not.toHaveBeenCalled();
    expect(fixture.window.maximize).not.toHaveBeenCalled();
    expect(fixture.window.unmaximize).not.toHaveBeenCalled();
    expect(fixture.window.close).not.toHaveBeenCalled();
  });

  it("allows SHELL_IPC.state and SHELL_IPC.command from the genuine titlebar webContents", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const fixture = await createWindowManagerFixture();
    activeHosts.push(fixture.host);

    expect(fixture.titlebar!.getURL()).toBe("app://shell/titlebar");
    expect(fixture.getState({ sender: fixture.titlebar })).toEqual({
      platform: "linux",
      maximized: false,
      focused: true,
    });

    fixture.sendCommand({ sender: fixture.titlebar }, "minimize");
    expect(fixture.window.minimize).toHaveBeenCalledOnce();

    fixture.sendCommand({ sender: fixture.titlebar }, "maximize");
    expect(fixture.window.maximize).toHaveBeenCalledOnce();
    expect(fixture.window.unmaximize).not.toHaveBeenCalled();

    fixture.sendCommand({ sender: fixture.titlebar }, "maximize");
    expect(fixture.window.unmaximize).toHaveBeenCalledOnce();

    fixture.sendCommand({ sender: fixture.titlebar }, "close");
    expect(fixture.window.close).toHaveBeenCalledOnce();
  });
});
