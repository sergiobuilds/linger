package localmodels

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestByokMultiModelBackwardCompatibleSingleModelLoading(t *testing.T) {
	stateDir := t.TempDir()
	legacy := `{
  "schema": "localmodels.byok-credentials/v2",
  "protocol": "openai-chat",
  "base_url": "https://api.example.com",
  "path": "/v1",
  "endpoint": "/chat/completions",
  "api_key": "sk-legacy-single",
  "model_id": "vendor/legacy-1",
  "context_window": 65536,
  "explicit_context_window": true,
  "supported_efforts": ["low", "high"],
  "native_json_schema": "supported_streaming",
  "key_saved": true
}`
	if err := writePrivateRawBytes(filepath.Join(stateDir, byokCredentialsFileName), []byte(legacy)); err != nil {
		t.Fatal(err)
	}

	creds, err := LoadByokCredentials(stateDir)
	if err != nil || creds == nil {
		t.Fatalf("LoadByokCredentials = %+v, %v", creds, err)
	}
	if creds.ModelID != "vendor/legacy-1" || creds.ContextWindow != 65536 || len(creds.Models) != 0 {
		t.Fatalf("unexpected single-model creds: %+v", creds)
	}
	models := creds.EffectiveModels()
	if len(models) != 1 || models[0].ModelID != "vendor/legacy-1" || models[0].ContextWindow != 65536 ||
		models[0].NativeJSONSchema != piNativeJSONSchemaSupportedStreaming ||
		!slices.Equal(models[0].SupportedEfforts, []string{"low", "high"}) {
		t.Fatalf("EffectiveModels = %+v", models)
	}
	summary := ByokSummaryFrom(creds)
	if summary.ModelID != "vendor/legacy-1" || len(summary.ModelIDs) != 0 {
		t.Fatalf("single-model summary should omit model_ids: %+v", summary)
	}
}

func TestByokMultiModelPersistencePiMaterializationAndMatching(t *testing.T) {
	stateDir := t.TempDir()
	creds := ByokCredentials{
		Protocol:    "openai-chat",
		BaseURL:     "https://router.example.com",
		Path:        "/v1",
		Endpoint:    "/chat/completions",
		APIKey:      "sk-router-multi",
		ModelID:     "openai/gpt-5",
		Concurrency: 6,
		Models: []ByokModelConfig{
			{
				ModelID:          "openai/gpt-5",
				ContextWindow:    200000,
				SupportedEfforts: []string{"low", "medium", "high"},
				ThinkingControl:  savedEffortOff,
				NativeJSONSchema: piNativeJSONSchemaSupportedStreaming,
			},
			{
				ModelID:          "anthropic/claude-sonnet-4-5",
				ContextWindow:    128000,
				SupportedEfforts: []string{"none", "high"},
				NativeJSONSchema: piNativeJSONSchemaUnsupported,
			},
			{
				ModelID:          "qwen/qwen3-coder",
				ContextWindow:    65536,
				ThinkingControl:  savedChatTemplate,
				NativeJSONSchema: piNativeJSONSchemaSupportedBuffered,
			},
		},
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatalf("SaveByokCredentials: %v", err)
	}

	loaded, err := LoadByokCredentials(stateDir)
	if err != nil || loaded == nil {
		t.Fatalf("LoadByokCredentials: %+v, %v", loaded, err)
	}
	wantIDs := []string{"openai/gpt-5", "anthropic/claude-sonnet-4-5", "qwen/qwen3-coder"}
	if !slices.Equal(loaded.EnabledModelIDs(), wantIDs) {
		t.Fatalf("EnabledModelIDs = %v, want %v", loaded.EnabledModelIDs(), wantIDs)
	}
	if loaded.ContextWindow != 200000 || loaded.NativeJSONSchema != piNativeJSONSchemaSupportedStreaming {
		t.Fatalf("primary fields not synced from models[0]: %+v", loaded)
	}

	// Mutating a returned copy must never poison the stat-validated cache.
	loaded.Models[0].SupportedEfforts[0] = "mutated"
	reloaded, err := LoadByokCredentials(stateDir)
	if err != nil || reloaded == nil {
		t.Fatalf("reloaded = %+v, %v", reloaded, err)
	}
	if reloaded.Models[0].SupportedEfforts[0] != "low" {
		t.Fatalf("cache was mutated through returned slice: %+v", reloaded.Models[0].SupportedEfforts)
	}

	summary := ByokSummaryFrom(reloaded)
	if summary.ModelID != "openai/gpt-5" || !slices.Equal(summary.ModelIDs, wantIDs) {
		t.Fatalf("ByokSummaryFrom = %+v, want model_ids=%v", summary, wantIDs)
	}

	piBaseURL, piAPI, direct := DirectPiByokTarget(*reloaded)
	if !direct {
		t.Fatalf("expected direct Pi target")
	}
	piDir, runtimeModel, err := WriteByokPiProfile(stateDir, *reloaded, piBaseURL, piAPI)
	if err != nil {
		t.Fatalf("WriteByokPiProfile: %v", err)
	}
	if runtimeModel != "localmodels-byok/openai/gpt-5" {
		t.Fatalf("runtimeModel = %q", runtimeModel)
	}
	if !managedPiMatchesByok(stateDir, *reloaded, piBaseURL, piAPI) {
		t.Fatal("managedPiMatchesByok = false for freshly materialized multi-model profile")
	}

	providers := readManagedPiModels(piDir)
	entry := providers[byokPiProviderID]
	if len(entry.Models) != 3 {
		t.Fatalf("models.json has %d models, want 3: %+v", len(entry.Models), entry.Models)
	}
	if entry.Models[0].ID != "openai/gpt-5" || entry.Models[0].ContextWindow != 200000 ||
		entry.Models[1].ID != "anthropic/claude-sonnet-4-5" || entry.Models[1].ContextWindow != 128000 ||
		entry.Models[2].ID != "qwen/qwen3-coder" || entry.Models[2].ContextWindow != 65536 {
		t.Fatalf("unexpected materialized models: %+v", entry.Models)
	}
	if entry.Models[2].Compat == nil || entry.Models[2].Compat.ThinkingFormat != "qwen-chat-template" {
		t.Fatalf("expected qwen-chat-template compat on model 3, got %+v", entry.Models[2].Compat)
	}

	// Drift in any single model (missing model or changed context window) must fail managedPiMatchesByok.
	drifted := reloaded.clone()
	drifted.Models[1].ContextWindow = 262144
	if managedPiMatchesByok(stateDir, drifted, piBaseURL, piAPI) {
		t.Fatal("managedPiMatchesByok = true despite contextWindow drift on secondary model")
	}
	subset := reloaded.clone()
	subset.Models = subset.Models[:2]
	if managedPiMatchesByok(stateDir, subset, piBaseURL, piAPI) {
		t.Fatal("managedPiMatchesByok = true despite model count mismatch")
	}

	// SyncByokProviderOnly updates all N models without overwriting an existing local default.
	if err := writeManagedPiSettings(piDir, piSettingsFile{
		DefaultProvider: "localmodels-lib-qwen",
		DefaultModel:    "qwen3-8b",
	}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := SyncByokProviderOnly(stateDir, subset, piBaseURL, piAPI); err != nil {
		t.Fatalf("SyncByokProviderOnly: %v", err)
	}
	if got := readManagedPiSettings(piDir); got.DefaultProvider != "localmodels-lib-qwen" {
		t.Fatalf("SyncByokProviderOnly clobbered local default: %+v", got)
	}
	if got := readManagedPiModels(piDir)[byokPiProviderID].Models; len(got) != 2 {
		t.Fatalf("SyncByokProviderOnly wrote %d models, want 2", len(got))
	}
}

func TestByokMultiModelApplyResolveRefreshAndRemove(t *testing.T) {
	var chatCalls atomic.Int32
	var listCalls atomic.Int32
	windowB := 65536
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/models":
			listCalls.Add(1)
			_, _ = w.Write([]byte(`{"data":[` +
				`{"id":"router/model-a","context_length":131072,"supported_reasoning_efforts":["low","high"]},` +
				`{"id":"router/model-b","context_length":` + jsonNumber(windowB) + `,"supported_reasoning_efforts":["none","medium"]},` +
				`{"id":"router/model-c","context_length":32768}` +
				`]}`))
		case "/v1/chat/completions":
			chatCalls.Add(1)
			var req struct {
				Model          string         `json:"model"`
				ResponseFormat map[string]any `json:"response_format"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			if req.Model == "router/missing" {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":{"message":"model not found"}}`))
				return
			}
			if req.ResponseFormat != nil {
				if req.Model == "router/model-a" {
					w.Header().Set("Content-Type", "text/event-stream")
					_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"ok\\\":true}\"}}]}\n\ndata: [DONE]\n\n"))
					return
				}
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"json_schema unsupported"}`))
				return
			}
			_, _ = w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"OK"}}]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	stateDir := t.TempDir()
	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	defer ms.Close()

	// Apply with 2 models: model-a (primary) and model-b.
	status, err := ms.Apply(t.Context(), ModelSourceApply{
		Mode:    "byok",
		Runtime: "pi",
		Byok: &wire.ByokConfigInput{
			BaseURL:  server.URL,
			Path:     "/v1",
			Endpoint: "/chat/completions",
			Protocol: "openai-chat",
			APIKey:   "sk-multi",
			ModelID:  "router/model-a",
			ModelIDs: []string{"router/model-a", "router/model-b"},
		},
	})
	if err != nil {
		t.Fatalf("Apply multi-model BYOK: %v", err)
	}
	if status.RuntimeModel != "localmodels-byok/router/model-a" ||
		!slices.Equal(status.Byok.ModelIDs, []string{"router/model-a", "router/model-b"}) {
		t.Fatalf("unexpected Apply status: %+v", status)
	}

	// ResolvePiModel returns each model's distinct capabilities.
	bA := ms.ResolvePiModel("localmodels-byok/router/model-a")
	bB := ms.ResolvePiModel("localmodels-byok/router/model-b")
	bRemoved := ms.ResolvePiModel("localmodels-byok/router/not-enabled")
	if bA.ContextWindow != 131072 || !bA.SupportsNativeJSONSchema(true) || !slices.Equal(bA.Efforts, []string{"low", "high"}) {
		t.Fatalf("model-a binding = %+v", bA)
	}
	if bB.ContextWindow != 65536 || bB.SupportsNativeJSONSchema(false) || !slices.Equal(bB.Efforts, []string{"none", "medium"}) {
		t.Fatalf("model-b binding = %+v", bB)
	}
	if bRemoved.Directory != ManagedPiDir(stateDir) || bRemoved.ContextWindow != 0 || bRemoved.PiModel != "" {
		t.Fatalf("disabled model inherited capabilities: %+v", bRemoved)
	}

	// Adding a 3rd model reuses model-b's verified state without re-probing model-b.
	callsBeforeAdd := chatCalls.Load()
	status, err = ms.Apply(t.Context(), ModelSourceApply{
		Mode:    "byok",
		Runtime: "pi",
		Byok: &wire.ByokConfigInput{
			BaseURL:       server.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			Protocol:      "openai-chat",
			ReuseSavedKey: new(true),
			ModelID:       "router/model-a",
			ModelIDs:      []string{"router/model-a", "router/model-b", "router/model-c"},
		},
	})
	if err != nil {
		t.Fatalf("Apply adding 3rd model: %v", err)
	}
	if !slices.Equal(status.Byok.ModelIDs, []string{"router/model-a", "router/model-b", "router/model-c"}) {
		t.Fatalf("status.Byok.ModelIDs = %v", status.Byok.ModelIDs)
	}
	// Expect 4 calls: primary (conn + schema) + new model-c (conn + schema); model-b skipped!
	if delta := chatCalls.Load() - callsBeforeAdd; delta != 4 {
		t.Fatalf("expected 4 probe calls (primary + new model-c), got %d", delta)
	}

	// RefreshAutomaticByokWindow updates model-b's window when /models changes it.
	windowB = 98304
	ms.RefreshAutomaticByokWindow(t.Context())
	if got := ms.ResolvePiModel("localmodels-byok/router/model-b").ContextWindow; got != 98304 {
		t.Fatalf("model-b ContextWindow after refresh = %d, want 98304", got)
	}

	// Removing models down to 1 cleans models.json and omits model_ids from summary and disk.
	status, err = ms.Apply(t.Context(), ModelSourceApply{
		Mode:    "byok",
		Runtime: "pi",
		Byok: &wire.ByokConfigInput{
			BaseURL:       server.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			Protocol:      "openai-chat",
			ReuseSavedKey: new(true),
			ModelID:       "router/model-b",
		},
	})
	if err != nil {
		t.Fatalf("Apply reducing to single model: %v", err)
	}
	if status.Byok.ModelID != "router/model-b" || len(status.Byok.ModelIDs) != 0 {
		t.Fatalf("expected single-model summary without model_ids: %+v", status.Byok)
	}
	raw, err := os.ReadFile(filepath.Join(stateDir, byokCredentialsFileName))
	if err != nil {
		t.Fatal(err)
	}
	var rawDoc map[string]any
	if err := json.Unmarshal(raw, &rawDoc); err != nil {
		t.Fatal(err)
	}
	if _, hasModels := rawDoc["models"]; hasModels {
		t.Fatalf("single-model byok.json should omit models key: %s", raw)
	}
}

func TestByokMultiModelPiCatalogMergeAndSelfHosted(t *testing.T) {
	stateDir := t.TempDir()
	byok := ByokCredentials{
		Protocol:    "openai-chat",
		BaseURL:     "https://router.example.com",
		Path:        "/v1",
		Endpoint:    "/chat/completions",
		APIKey:      "sk-a",
		ModelID:     "openai/gpt-5",
		Concurrency: 8,
		Models: []ByokModelConfig{
			{ModelID: "openai/gpt-5", ContextWindow: 200000, SupportedEfforts: []string{"low", "high"}},
			{ModelID: "anthropic/claude-sonnet-4-5", ContextWindow: 128000, SupportedEfforts: []string{"none", "medium"}},
		},
	}
	hosted := ByokCredentials{
		selfHosted:  true,
		Protocol:    "openai-chat",
		BaseURL:     "http://127.0.0.1:8000",
		Path:        "/v1",
		Endpoint:    "/chat/completions",
		APIKey:      "sk-b",
		ModelID:     "vllm/qwen3",
		Concurrency: 2,
		Models: []ByokModelConfig{
			{ModelID: "vllm/qwen3", ContextWindow: 65536, SupportedEfforts: []string{"low", "medium"}},
			{ModelID: "vllm/llama4", ContextWindow: 32768},
		},
	}
	for _, c := range []ByokCredentials{byok, hosted} {
		if err := SaveByokCredentials(stateDir, c); err != nil {
			t.Fatal(err)
		}
	}

	// Self-hosted EnsureGatewayForModel accepts any enabled model and rejects removed ones.
	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	defer ms.Close()
	for _, selector := range []string{hosted.ModelSelector("vllm/qwen3"), hosted.ModelSelector("vllm/llama4")} {
		if err := ms.EnsureGatewayForModel(context.Background(), "pi", selector); err != nil {
			t.Fatalf("EnsureGatewayForModel(%q): %v", selector, err)
		}
		if got := ms.ResolvePiModel(selector).PiModel; got != selector {
			t.Fatalf("ResolvePiModel(%q).PiModel = %q", selector, got)
		}
	}
	if err := ms.EnsureGatewayForModel(context.Background(), "pi", hosted.ModelSelector("vllm/removed")); err == nil {
		t.Fatal("EnsureGatewayForModel accepted disabled self-hosted model")
	}

	// PiCatalog.Merge in BYOK mode keeps ALL enabled BYOK models + ALL self-hosted models + local models.
	var catalog *PiCatalog
	listed := []provider.RuntimeModel{
		{ID: "vendor-login/ignored", Label: "Signed in", AllowedReasoningEffort: []string{"low"}},
		{ID: byok.ModelSelector("openai/gpt-5"), Label: byok.ModelSelector("openai/gpt-5"), AllowedReasoningEffort: []string{"low", "high"}, DefaultReasoningEffort: "high", IsDefault: true},
		{ID: byok.ModelSelector("anthropic/claude-sonnet-4-5"), Label: byok.ModelSelector("anthropic/claude-sonnet-4-5"), AllowedReasoningEffort: []string{"none", "medium"}, DefaultReasoningEffort: "medium"},
		{ID: hosted.ModelSelector("vllm/qwen3"), Label: hosted.ModelSelector("vllm/qwen3"), AllowedReasoningEffort: []string{"low", "medium"}, DefaultReasoningEffort: "medium"},
		{ID: hosted.ModelSelector("vllm/llama4"), Label: hosted.ModelSelector("vllm/llama4"), AllowedReasoningEffort: []string{"low", "high"}, DefaultReasoningEffort: "high"},
		{ID: testPiModel, Label: "Local", AllowedReasoningEffort: []string{"low", "high"}},
	}
	source := &OverlayState{Mode: "byok", Runtime: "pi", RuntimeModel: byok.selector(), ModelLabel: byok.ModelID}
	merged := catalog.Merge(piDiagnostic("ready", listed...), source, EndpointCapabilities(stateDir), nil)[1]
	wantOrder := []string{
		byok.ModelSelector("openai/gpt-5"),
		byok.ModelSelector("anthropic/claude-sonnet-4-5"),
		hosted.ModelSelector("vllm/qwen3"),
		hosted.ModelSelector("vllm/llama4"),
		testPiModel,
	}
	if !slices.Equal(modelIDs(merged), wantOrder) {
		t.Fatalf("merged catalog = %v, want %v", modelIDs(merged), wantOrder)
	}
	if !merged.Models[0].IsDefault || merged.Models[0].Label != "openai/gpt-5" || merged.Models[0].Concurrency != 8 || merged.Models[0].DefaultReasoningEffort != "low" {
		t.Fatalf("primary BYOK entry = %+v", merged.Models[0])
	}
	if merged.Models[1].IsDefault || merged.Models[1].Label != "anthropic/claude-sonnet-4-5" || merged.Models[1].Concurrency != 8 || merged.Models[1].DefaultReasoningEffort != "none" {
		t.Fatalf("secondary BYOK entry = %+v", merged.Models[1])
	}
	if merged.Models[2].IsDefault || merged.Models[2].Label != "vllm/qwen3" || merged.Models[2].Concurrency != 2 {
		t.Fatalf("primary self-hosted entry = %+v", merged.Models[2])
	}
	if merged.Models[3].IsDefault || merged.Models[3].Label != "vllm/llama4" || merged.Models[3].Concurrency != 2 {
		t.Fatalf("secondary self-hosted entry = %+v", merged.Models[3])
	}
}

func jsonNumber(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}
