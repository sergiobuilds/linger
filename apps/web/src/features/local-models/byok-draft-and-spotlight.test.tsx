import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import {
  createMemoryRouter,
  Link,
  RouterProvider,
  useLocation,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { isByokDraftDirty } from "./byok-endpoint";
import { ModelsPage } from "./local-models-page";
import type { LocalModelsView } from "./local-models-queries";
import {
  gb,
  labView,
  localModel,
  modelView,
} from "./local-models-test-support";
import {
  type ModelSourceStatus,
  modelSourceQueryKey,
} from "./model-source-queries";

const tenantId = "tenant-northstar";
const viewPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
const modelSourcePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";
const staticMetricsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/static-metrics";
const modelSourceTestPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/test";

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}

async function renderModelsInDataRouter({
  daemonVersion,
  source,
  view,
}: {
  daemonVersion?: string;
  source?:
    | Record<string, unknown>
    | (() => Record<string, unknown> | undefined);
  view: LocalModelsView;
}) {
  const runtime = createTestTeamHubRuntime();
  const template = runtime.seed.localComputers[0]!;
  runtime.seed.localComputers = [
    {
      ...template,
      computer_id: view.computer.computer_id,
      ...(daemonVersion !== undefined ? { daemon_version: daemonVersion } : {}),
      display_name: view.computer.display_name,
      status: view.computer.status,
    },
  ];
  runtime.server
    .on("GET", modelSourcePath, ({ params }) => {
      const currentSource = typeof source === "function" ? source() : source;
      return Response.json({
        computer_id: params.computerId,
        online: true,
        viewer_is_owner: true,
        ...(currentSource ? { status: currentSource } : {}),
      });
    })
    .on("GET", viewPath, ({ params }) =>
      params.computerId === view.computer.computer_id
        ? view
        : teamHubErrorResponse(404, "LOCAL_COMPUTER_NOT_FOUND"),
    )
    .on("GET", staticMetricsPath, ({ params }) =>
      Response.json({
        available: false,
        captured_at: "2026-12-22T09:00:00Z",
        computer_id: params.computerId,
        models: [],
        online: view.computer.status === "online",
        viewer_is_owner: view.viewer_is_owner,
      }),
    )
    .on("POST", viewPath, ({ params }) =>
      Response.json(
        { action: "refresh", computer_id: params.computerId },
        { status: 202 },
      ),
    );

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await queryClient.ensureQueryData(
    localComputersQueryOptions(runtime.client, tenantId),
  );

  const router = createMemoryRouter(
    [
      {
        element: (
          <>
            <Link to={`/t/${tenantId}/settings/account`}>Go to Account</Link>
            <Suspense fallback={<p>Loading</p>}>
              <ModelsPage />
            </Suspense>
            <LocationProbe />
          </>
        ),
        path: "/t/:tenantId/settings/models",
      },
      {
        element: (
          <>
            <p>Account destination</p>
            <LocationProbe />
          </>
        ),
        path: "/t/:tenantId/settings/account",
      },
      {
        element: (
          <>
            <p>Login destination</p>
            <LocationProbe />
          </>
        ),
        path: "/login",
      },
    ],
    { initialEntries: [`/t/${tenantId}/settings/models`] },
  );

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  return { queryClient, router, runtime };
}

describe("Models BYOK draft retention & FeaturedModelSpotlight controls", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("retains BYOK form draft across tab switches, toggles secret visibility, and warns before leaving", async () => {
    await renderModelsInDataRouter({
      source: {
        byok: { configured: false, key_saved: false },
        mode: "local",
        runtime: "pi",
        runtime_model: "qwen-local",
      },
      view: labView(),
    });

    const tabs = await screen.findByRole("tablist", { name: "Model source" });
    fireEvent.click(within(tabs).getByRole("tab", { name: "BYOK" }));

    const apiUrl = await screen.findByLabelText("API URL");
    const apiKey = screen.getByLabelText("API key");
    const model = screen.getByRole("combobox", { name: "Model" });

    fireEvent.change(apiUrl, {
      target: { value: "https://api.acme.test/v1/chat/completions" },
    });
    fireEvent.change(apiKey, { target: { value: "sk-draft-secret" } });
    fireEvent.change(model, { target: { value: "acme/reasoning-1" } });

    // Eye toggle reveals and re-masks the BYOK API key.
    expect(apiKey).toHaveAttribute("type", "password");
    fireEvent.click(screen.getByRole("button", { name: "Show API key" }));
    expect(apiKey).toHaveAttribute("type", "text");
    fireEvent.click(screen.getByRole("button", { name: "Mask API key" }));
    expect(apiKey).toHaveAttribute("type", "password");

    // Switching to Local model and back preserves every entered BYOK field.
    fireEvent.click(within(tabs).getByRole("tab", { name: /Local model/ }));
    expect(await screen.findByRole("region", { name: "Models" })).toBeVisible();

    fireEvent.click(within(tabs).getByRole("tab", { name: "BYOK" }));
    expect(await screen.findByLabelText("API URL")).toHaveValue(
      "https://api.acme.test/v1/chat/completions",
    );
    expect(screen.getByLabelText("API key")).toHaveValue("sk-draft-secret");
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveValue(
      "acme/reasoning-1",
    );

    // Attempting to navigate away warns with a confirmation modal.
    fireEvent.click(screen.getByRole("link", { name: "Go to Account" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Discard unsaved changes?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.getByTestId("location")).toHaveTextContent(
      `/t/${tenantId}/settings/models`,
    );

    fireEvent.click(screen.getByRole("link", { name: "Go to Account" }));
    fireEvent.click(
      within(
        await screen.findByRole("dialog", { name: "Discard unsaved changes?" }),
      ).getByRole("button", { name: "Discard" }),
    );
    expect(await screen.findByText("Account destination")).toBeVisible();
  });

  it("clears dirty state after cancelling saved BYOK edits so navigation is not blocked", async () => {
    await renderModelsInDataRouter({
      source: {
        byok: {
          base_url: "https://api.acme.test",
          configured: true,
          endpoint: "chat/completions",
          key_saved: true,
          model_id: "acme/saved-1",
          path: "/v1",
        },
        mode: "byok",
        runtime: "codex",
        runtime_model: "acme/saved-1",
      },
      view: labView(),
    });

    const model = await screen.findByRole("combobox", { name: "Model" });
    fireEvent.change(model, { target: { value: "acme/edited-2" } });

    const tabs = await screen.findByRole("tablist", { name: "Model source" });
    fireEvent.click(within(tabs).getByRole("tab", { name: /Local model/ }));
    expect(await screen.findByRole("region", { name: "Models" })).toBeVisible();

    // Returning to BYOK keeps the edited model ID.
    fireEvent.click(within(tabs).getByRole("tab", { name: /BYOK/ }));
    expect(await screen.findByRole("combobox", { name: "Model" })).toHaveValue(
      "acme/edited-2",
    );

    // Cancelling restores the saved config and clears the dirty blocker.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Model" })).toHaveValue(
        "acme/saved-1",
      ),
    );
    fireEvent.click(screen.getByRole("link", { name: "Go to Account" }));
    expect(await screen.findByText("Account destination")).toBeVisible();
  });

  it("allows /login redirects through the unsaved BYOK blocker", async () => {
    const { router } = await renderModelsInDataRouter({
      source: {
        byok: { configured: false, key_saved: false },
        mode: "local",
        runtime: "pi",
        runtime_model: "qwen-local",
      },
      view: labView(),
    });

    const tabs = await screen.findByRole("tablist", { name: "Model source" });
    fireEvent.click(within(tabs).getByRole("tab", { name: "BYOK" }));

    fireEvent.change(await screen.findByLabelText("API URL"), {
      target: { value: "https://api.acme.test/v1/chat/completions" },
    });
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-unsaved" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Model" }), {
      target: { value: "acme/unsaved-model" },
    });

    await act(async () => {
      await router.navigate("/login?reason=session-expired", { replace: true });
    });

    expect(
      screen.queryByRole("dialog", { name: "Discard unsaved changes?" }),
    ).toBeNull();
    expect(await screen.findByText("Login destination")).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent("/login");
  });

  it("drops cancelled BYOK drafts so refetched config is not flagged dirty or tested with stale fields", async () => {
    const initialSource: ModelSourceStatus = {
      byok: {
        base_url: "https://api.acme.test",
        configured: true,
        endpoint: "chat/completions",
        key_saved: true,
        model_id: "acme/saved-1",
        path: "/v1",
      },
      mode: "byok",
      runtime: "codex",
      runtime_model: "acme/saved-1",
    };
    let currentSource: ModelSourceStatus = initialSource;

    expect(
      isByokDraftDirty(
        {
          apiKey: "",
          editing: false,
          modelId: "acme/stale-0",
          urlValue: "https://stale.acme.test/v1/chat/completions",
        },
        initialSource,
      ),
    ).toBe(false);

    const view = labView();
    const { queryClient, runtime } = await renderModelsInDataRouter({
      source: () => currentSource,
      view,
    });

    const testedModels: string[] = [];
    runtime.server.on("POST", modelSourceTestPath, ({ body }) => {
      const byok = (body as { byok?: { model_id?: string } } | undefined)?.byok;
      if (byok?.model_id) testedModels.push(byok.model_id);
      return Response.json({
        context_window: 128000,
        model_id: byok?.model_id ?? "unknown",
        protocol: "openai_compatible",
        url: "https://api.acme.test/v1/chat/completions",
      });
    });

    fireEvent.change(await screen.findByRole("combobox", { name: "Model" }), {
      target: { value: "acme/edited-2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Model" })).toHaveValue(
        "acme/saved-1",
      ),
    );

    // Simulate a background refetch returning a newer BYOK config with the same mode and saveRevision.
    currentSource = {
      ...initialSource,
      byok: {
        ...initialSource.byok,
        model_id: "acme/refetched-3",
      },
      runtime_model: "acme/refetched-3",
    };
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: modelSourceQueryKey(tenantId, view.computer.computer_id),
      });
    });

    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Model" })).toHaveValue(
        "acme/refetched-3",
      ),
    );

    // Clicking Test uses the refetched config rather than the old cancelled snapshot.
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() => expect(testedModels).toEqual(["acme/refetched-3"]));

    // Leaving the page is not blocked by any stale cancelled draft.
    fireEvent.click(screen.getByRole("link", { name: "Go to Account" }));
    expect(
      screen.queryByRole("dialog", { name: "Discard unsaved changes?" }),
    ).toBeNull();
    expect(await screen.findByText("Account destination")).toBeVisible();
  });

  it("hides FeaturedModelSpotlight when catalog is empty or a host blocker is active, and persists dismiss", async () => {
    // 1. Empty catalog hides FeaturedModelSpotlight.
    await renderModelsInDataRouter({
      view: labView({ models: [] }),
    });
    expect(await screen.findByText("No local models available")).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Featured model: Inkling 2 Mini" }),
    ).toBeNull();

    // 2. Host blocker (GPU unsupported) hides FeaturedModelSpotlight.
    cleanup();
    await renderModelsInDataRouter({
      view: labView({
        models: [
          modelView(
            localModel({
              availability: {
                downloadable: false,
                reason: { code: "GPU_UNSUPPORTED", gpu_vendor: "amd" },
              },
              fit: "none",
              id: "qwen-unsupported",
              memory_bytes: gb(8),
              name: "Qwen 8B",
              pool: undefined,
            }),
          ),
        ],
      }),
    });
    expect(
      await screen.findByRole("complementary", {
        name: "Local model requirements",
      }),
    ).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Featured model: Inkling 2 Mini" }),
    ).toBeNull();

    // 3. Dismiss button hides FeaturedModelSpotlight and persists in localStorage.
    cleanup();
    await renderModelsInDataRouter({
      view: labView(),
    });
    const spotlight = await screen.findByRole("region", {
      name: "Featured model: Inkling 2 Mini",
    });
    fireEvent.click(
      within(spotlight).getByRole("button", {
        name: "Dismiss featured model spotlight",
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("region", {
          name: "Featured model: Inkling 2 Mini",
        }),
      ).toBeNull(),
    );

    // Remounting keeps the spotlight dismissed.
    cleanup();
    await renderModelsInDataRouter({
      view: labView(),
    });
    await screen.findByRole("region", { name: "Models" });
    expect(
      screen.queryByRole("region", { name: "Featured model: Inkling 2 Mini" }),
    ).toBeNull();
  });

  it("enables multiple BYOK models from /models and manual entry, promotes default, and saves model_ids", async () => {
    const modelsPath =
      "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/models";
    const switches: unknown[] = [];
    const savedSource: Record<string, unknown> = {
      byok: {
        base_url: "https://router.example.com",
        configured: true,
        endpoint: "/chat/completions",
        key_saved: true,
        model_id: "openai/gpt-5",
        path: "/v1",
        protocol: "openai-chat",
      },
      direct_pi: true,
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/openai/gpt-5",
    };

    const { runtime } = await renderModelsInDataRouter({
      source: () => savedSource,
      view: labView(),
    });
    runtime.server
      .on("POST", modelsPath, () =>
        Response.json({
          models: [
            { context_window: 200000, id: "openai/gpt-5" },
            { context_window: 128000, id: "anthropic/claude-sonnet-4-5" },
            { context_window: 65536, id: "qwen/qwen3-coder" },
          ],
          url: "https://router.example.com/v1/models",
        }),
      )
      .on("POST", modelSourcePath, ({ body, params }) => {
        switches.push(body);
        const byok = (
          body as { byok?: { model_id?: string; model_ids?: string[] } }
        ).byok;
        const nextByok = {
          ...(savedSource.byok as Record<string, unknown>),
          model_id: byok?.model_id,
          ...(byok?.model_ids ? { model_ids: byok.model_ids } : {}),
        };
        if (!byok?.model_ids) delete nextByok.model_ids;
        savedSource.byok = nextByok;
        savedSource.runtime_model = `localmodels-byok/${byok?.model_id}`;
        return Response.json({
          computer_id: params.computerId,
          online: true,
          status: savedSource,
          updated_agent_count: 0,
          viewer_is_owner: true,
        });
      });

    // Starts clean as a single saved model with no extra chip clutter.
    expect(await screen.findByRole("combobox", { name: "Model" })).toHaveValue(
      "openai/gpt-5",
    );
    expect(screen.queryByRole("list", { name: "Enabled models" })).toBeNull();

    // Open /v1/models list and toggle on a second model.
    fireEvent.click(screen.getByRole("button", { name: "List models" }));
    fireEvent.click(
      await screen.findByRole("option", {
        name: /anthropic\/claude-sonnet-4-5/,
      }),
    );
    const enabledList = await screen.findByRole("list", {
      name: "Enabled models",
    });
    expect(within(enabledList).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText("2 models enabled")).toBeVisible();

    // Add a custom model ID manually via the inline Add model button.
    const modelInput = screen.getByRole("combobox", { name: "Model" });
    fireEvent.change(modelInput, { target: { value: "custom/reasoning-v2" } });
    fireEvent.click(screen.getByRole("button", { name: "Add model" }));
    expect(within(enabledList).getAllByRole("listitem")).toHaveLength(3);

    // Promote the second model to Default and remove the first.
    fireEvent.click(
      screen.getByRole("button", {
        name: "Set anthropic/claude-sonnet-4-5 as default",
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Remove openai/gpt-5" }),
    );
    expect(within(enabledList).getAllByRole("listitem")).toHaveLength(2);

    // Save sends primary model_id + ordered model_ids.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(switches).toHaveLength(1));
    expect(switches[0]).toEqual({
      byok: {
        base_url: "https://router.example.com",
        endpoint: "/chat/completions",
        model_id: "anthropic/claude-sonnet-4-5",
        model_ids: ["anthropic/claude-sonnet-4-5", "custom/reasoning-v2"],
        path: "/v1",
        protocol: "openai-chat",
        reuse_saved_key: true,
      },
      mode: "byok",
      runtime: "pi",
    });
    expect(
      await screen.findByText(
        /BYOK · anthropic\/claude-sonnet-4-5 \(\+1 more\)/,
      ),
    ).toBeVisible();
  });

  it("allows switching a saved multi-model self-hosted server to a Kit server without deadlocking Save", async () => {
    const modelsPath =
      "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/models";
    const switches: unknown[] = [];
    const savedSource: Record<string, unknown> = {
      byok: { configured: false, key_saved: false },
      direct_pi: true,
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok-vllm/vllm/qwen3",
      self_hosted: {
        active: true,
        audio: false,
        endpoint: {
          base_url: "https://vllm.example.com",
          configured: true,
          endpoint: "/chat/completions",
          key_saved: false,
          model_id: "vllm/qwen3",
          model_ids: ["vllm/qwen3", "vllm/llama4"],
          path: "/v1",
          protocol: "openai-chat",
        },
        kit: false,
      },
    };

    const { runtime } = await renderModelsInDataRouter({
      daemonVersion: "0.84.0",
      source: () => savedSource,
      view: labView(),
    });
    runtime.server
      .on("POST", modelsPath, () =>
        Response.json({
          audio: false,
          kit: true,
          models: [{ context_window: 32768, id: "qwen3-4b:Q4_K_M" }],
          url: "https://kit.example.com/v1/models",
        }),
      )
      .on("POST", modelSourcePath, ({ body, params }) => {
        switches.push(body);
        return Response.json({
          computer_id: params.computerId,
          online: true,
          status: {
            byok: { configured: false, key_saved: false },
            direct_pi: true,
            mode: "local",
            runtime: "pi",
            runtime_model: "localmodels-lib-qwen3/qwen3-4b:Q4_K_M",
            self_hosted: {
              active: true,
              audio: false,
              endpoint: {
                base_url: "https://kit.example.com",
                configured: true,
                endpoint: "/chat/completions",
                key_saved: false,
                model_id: "qwen3-4b:Q4_K_M",
                path: "/v1",
                protocol: "openai-chat",
              },
              kit: true,
            },
          },
          updated_agent_count: 1,
          viewer_is_owner: true,
        });
      });

    // Starts on Self-hosted with two saved multi-model chips.
    const enabledList = await screen.findByRole("list", {
      name: "Enabled models",
    });
    expect(within(enabledList).getAllByRole("listitem")).toHaveLength(2);

    // Point the self-hosted URL at a Kit server and probe its /v1/models list.
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://kit.example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "List models" }));
    fireEvent.click(
      await screen.findByRole("option", { name: /qwen3-4b:Q4_K_M/ }),
    );

    // Hidden multi-model state is cleared and Save is enabled.
    expect(screen.queryByRole("list", { name: "Enabled models" })).toBeNull();
    const saveButton = screen.getByRole("button", { name: "Save" });
    expect(saveButton).toBeEnabled();
    fireEvent.click(saveButton);

    await waitFor(() => expect(switches).toHaveLength(1));
    expect(switches[0]).toEqual({
      kit_audio: false,
      mode: "local",
      runtime: "pi",
      self_hosted: {
        base_url: "https://kit.example.com",
        endpoint: "/chat/completions",
        model_id: "qwen3-4b:Q4_K_M",
        path: "/v1",
        protocol: "openai-chat",
      },
    });
  });

  it("disables multi-model BYOK selection below daemon 0.84.0 and enables it at 0.84.0 and dev", async () => {
    const modelsPath =
      "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/models";
    const baseSource = {
      byok: {
        base_url: "https://router.example.com",
        configured: true,
        endpoint: "/chat/completions",
        key_saved: true,
        model_id: "openai/gpt-5",
        path: "/v1",
        protocol: "openai-chat",
      },
      direct_pi: true,
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/openai/gpt-5",
    };

    const runCase = async (
      daemonVersion: string | undefined,
      expectMultiModel: boolean,
    ) => {
      cleanup();
      const { runtime } = await renderModelsInDataRouter({
        daemonVersion,
        source: baseSource,
        view: labView(),
      });
      runtime.server.on("POST", modelsPath, () =>
        Response.json({
          models: [
            { id: "openai/gpt-5" },
            { id: "anthropic/claude-sonnet-4-5" },
          ],
          url: "https://router.example.com/v1/models",
        }),
      );

      expect(
        await screen.findByRole("combobox", { name: "Model" }),
      ).toHaveValue("openai/gpt-5");
      fireEvent.click(screen.getByRole("button", { name: "List models" }));
      fireEvent.click(
        await screen.findByRole("option", {
          name: /anthropic\/claude-sonnet-4-5/,
        }),
      );

      if (expectMultiModel) {
        const list = await screen.findByRole("list", {
          name: "Enabled models",
        });
        expect(within(list).getAllByRole("listitem")).toHaveLength(2);
      } else {
        expect(
          screen.queryByRole("list", { name: "Enabled models" }),
        ).toBeNull();
        expect(screen.getByRole("combobox", { name: "Model" })).toHaveValue(
          "anthropic/claude-sonnet-4-5",
        );
      }
    };

    await runCase("0.83.0", false);
    await runCase("0.84.0", true);
    await runCase("0.85.0", true);
    await runCase("dev", true);
    await runCase(undefined, true);
  });
});
