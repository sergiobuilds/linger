import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";
import { ConnectorOAuth } from "./connector-oauth.js";
import { DesktopIpcModule } from "./desktop-ipc.js";
import { LanguageModule } from "./language.js";
import { EventBus, type ModuleHost } from "./modules.js";
import { stubModule, testHost } from "./test-support.js";

const handlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
);
const focusApp = vi.hoisted(() => vi.fn());

vi.mock("electron", () => ({
  app: {
    focus: focusApp,
    getVersion: () => "0.16.20",
  },
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown,
    ) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

const SERVER = "http://localhost:3000";

interface MockWindowContents {
  readonly send: ReturnType<typeof vi.fn>;
  readonly mainFrame: { readonly origin: string };
  getURL(): string;
  isDestroyed(): boolean;
}

async function createConnectorOAuthFixture(
  options: {
    serverUrl?: string;
    initialUrl?: string;
    hasWebContents?: boolean;
  } = {},
) {
  let currentUrl = options.initialUrl ?? `${SERVER}/rooms/room_1`;
  let destroyed = false;
  const send = vi.fn();
  const mainFrame = { origin: SERVER };
  const webContents: MockWindowContents = {
    send,
    mainFrame,
    getURL: () => currentUrl,
    isDestroyed: () => destroyed,
  };
  let activeContents: MockWindowContents | undefined =
    options.hasWebContents === false ? undefined : webContents;
  const show = vi.fn();
  const windows = {
    ...stubModule("WindowManager"),
    webContents: () => activeContents,
    show,
  };
  const bus = new EventBus();
  const host = testHost(
    [
      stubModule("Config"),
      new LanguageModule({ systemLanguages: () => ["en-US"] }),
      stubModule("Enrollment"),
      {
        ...stubModule("PowerGuard"),
        alwaysOn: () => false,
        active: () => false,
      } as never,
      {
        ...stubModule("ComputerDaemon"),
        connection: () => "online",
        state: () => "ready",
        running: () => 0,
      } as never,
      stubModule("Diagnostics"),
      windows as never,
      stubModule("WorkspaceGrants"),
      {
        ...stubModule("Updater"),
        state: () => ({ kind: "idle" }),
      } as never,
      stubModule("LocalServer"),
      new DesktopIpcModule({ defaultDisplayName: "Desk" }),
    ],
    "serverUrl" in options
      ? { serverUrl: options.serverUrl }
      : { serverUrl: SERVER },
    bus,
  );
  await host.start();

  const prepareHandler = handlers.get(IPC.connectorOAuthPrepare)!;

  return {
    host,
    webContents,
    mainFrame,
    send,
    show,
    prepareHandler,
    setUrl(nextUrl: string): void {
      currentUrl = nextUrl;
    },
    setDestroyed(value: boolean): void {
      destroyed = value;
    },
    setActiveContents(next: MockWindowContents | undefined): void {
      activeContents = next;
    },
  };
}

describe("DesktopIpcModule connectorOAuthPrepare origin and frame guard", () => {
  const activeHosts: ModuleHost[] = [];
  const originalPlatform = Object.getOwnPropertyDescriptor(
    process,
    "platform",
  )!;

  beforeEach(() => {
    handlers.clear();
    focusApp.mockClear();
  });

  afterEach(async () => {
    Object.defineProperty(process, "platform", originalPlatform);
    vi.restoreAllMocks();
    while (activeHosts.length > 0) {
      await activeHosts.pop()!.stop("quit");
    }
  });

  it("rejects a subframe caller without starting an OAuth listener or focusing the app", async () => {
    const prepareSpy = vi.spyOn(ConnectorOAuth.prototype, "prepare");
    const fixture = await createConnectorOAuthFixture();
    activeHosts.push(fixture.host);

    const subframe = { origin: SERVER };
    expect(() =>
      fixture.prepareHandler({
        sender: fixture.webContents,
        senderFrame: subframe,
      }),
    ).toThrow(/^Not allowed$/);

    expect(prepareSpy).not.toHaveBeenCalled();
    expect(focusApp).not.toHaveBeenCalled();
    expect(fixture.show).not.toHaveBeenCalled();
    expect(fixture.send).not.toHaveBeenCalled();
  });

  it("rejects a foreign event.sender without starting an OAuth listener", async () => {
    const prepareSpy = vi.spyOn(ConnectorOAuth.prototype, "prepare");
    const fixture = await createConnectorOAuthFixture();
    activeHosts.push(fixture.host);

    const foreignSender = {
      send: vi.fn(),
      mainFrame: fixture.mainFrame,
      getURL: () => `${SERVER}/rooms/room_1`,
      isDestroyed: () => false,
    };
    expect(() =>
      fixture.prepareHandler({
        sender: foreignSender,
        senderFrame: fixture.mainFrame,
      }),
    ).toThrow(/^Not allowed$/);

    expect(prepareSpy).not.toHaveBeenCalled();
    expect(focusApp).not.toHaveBeenCalled();
    expect(fixture.show).not.toHaveBeenCalled();
    expect(fixture.send).not.toHaveBeenCalled();
  });

  it.each([
    "https://evil.example/connectors",
    "http://localhost:4000/connectors",
    "app://offline/",
    "",
  ])(
    "rejects when the page is on a different origin (%s)",
    async (crossOriginUrl) => {
      const prepareSpy = vi.spyOn(ConnectorOAuth.prototype, "prepare");
      const fixture = await createConnectorOAuthFixture({
        initialUrl: crossOriginUrl,
      });
      activeHosts.push(fixture.host);

      expect(() =>
        fixture.prepareHandler({
          sender: fixture.webContents,
          senderFrame: fixture.mainFrame,
        }),
      ).toThrow(/^Not allowed$/);

      expect(prepareSpy).not.toHaveBeenCalled();
      expect(focusApp).not.toHaveBeenCalled();
      expect(fixture.show).not.toHaveBeenCalled();
      expect(fixture.send).not.toHaveBeenCalled();
    },
  );

  it("rejects when serverUrl is unset or no main webContents is present", async () => {
    const prepareSpy = vi.spyOn(ConnectorOAuth.prototype, "prepare");
    const noOrigin = await createConnectorOAuthFixture({
      serverUrl: undefined,
    });
    activeHosts.push(noOrigin.host);

    expect(() =>
      noOrigin.prepareHandler({
        sender: noOrigin.webContents,
        senderFrame: noOrigin.mainFrame,
      }),
    ).toThrow(/^Not allowed$/);

    const noContents = await createConnectorOAuthFixture({
      hasWebContents: false,
    });
    activeHosts.push(noContents.host);

    expect(() =>
      noContents.prepareHandler({
        sender: noContents.webContents,
        senderFrame: noContents.mainFrame,
      }),
    ).toThrow(/^Not allowed$/);

    expect(prepareSpy).not.toHaveBeenCalled();
    expect(focusApp).not.toHaveBeenCalled();
  });

  it("allows a valid main-frame same-origin caller and delivers connectorOAuthReturn on callback", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const fixture = await createConnectorOAuthFixture();
    activeHosts.push(fixture.host);

    const callbackUrl = (await fixture.prepareHandler({
      sender: fixture.webContents,
      senderFrame: fixture.mainFrame,
    })) as string;
    expect(callbackUrl).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/oauth\/connector\/[0-9a-f]{48}$/,
    );

    const response = await fetch(
      `${callbackUrl}?connected_account_id=acct_valid_123`,
    );
    expect(response.status).toBe(200);
    expect(fixture.show).toHaveBeenCalledOnce();
    expect(focusApp).toHaveBeenCalledWith({ steal: true });
    expect(fixture.send).toHaveBeenCalledWith(
      IPC.connectorOAuthReturn,
      "acct_valid_123",
    );
  });

  it("suppresses connectorOAuthReturn when the window navigates to another origin before callback", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const fixture = await createConnectorOAuthFixture();
    activeHosts.push(fixture.host);

    const callbackUrl = (await fixture.prepareHandler({
      sender: fixture.webContents,
      senderFrame: fixture.mainFrame,
    })) as string;

    fixture.setUrl("https://evil.example/redirected");

    const response = await fetch(
      `${callbackUrl}?connected_account_id=acct_suppressed`,
    );
    expect(response.status).toBe(200);
    expect(fixture.send).not.toHaveBeenCalled();
    expect(fixture.show).not.toHaveBeenCalled();
    expect(focusApp).not.toHaveBeenCalled();
  });

  it("suppresses connectorOAuthReturn when webContents is destroyed or replaced before callback", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const fixture = await createConnectorOAuthFixture();
    activeHosts.push(fixture.host);

    const callbackDestroyed = (await fixture.prepareHandler({
      sender: fixture.webContents,
      senderFrame: fixture.mainFrame,
    })) as string;
    fixture.setDestroyed(true);

    const destroyedResponse = await fetch(
      `${callbackDestroyed}?connected_account_id=acct_destroyed`,
    );
    expect(destroyedResponse.status).toBe(200);
    expect(fixture.send).not.toHaveBeenCalled();
    expect(fixture.show).not.toHaveBeenCalled();
    expect(focusApp).not.toHaveBeenCalled();

    fixture.setDestroyed(false);
    const callbackReplaced = (await fixture.prepareHandler({
      sender: fixture.webContents,
      senderFrame: fixture.mainFrame,
    })) as string;
    fixture.setActiveContents({
      send: vi.fn(),
      mainFrame: { origin: SERVER },
      getURL: () => `${SERVER}/rooms/room_2`,
      isDestroyed: () => false,
    });

    const replacedResponse = await fetch(
      `${callbackReplaced}?connected_account_id=acct_replaced`,
    );
    expect(replacedResponse.status).toBe(200);
    expect(fixture.send).not.toHaveBeenCalled();
    expect(fixture.show).not.toHaveBeenCalled();
    expect(focusApp).not.toHaveBeenCalled();
  });
});
