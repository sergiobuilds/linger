package app

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestValidModelSourceSwitchMatchesRuntimeAndInputsToMode(t *testing.T) {
	claude, pi, antigravity := httpapi.ModelSourceRuntimeClaude, httpapi.ModelSourceRuntimePi, httpapi.ModelSourceRuntimeAntigravity
	unknown := httpapi.ModelSourceRuntime("gemini")
	model := "qwen3-4b:Q4_K_M"
	badModel := "../qwen"
	byok := &httpapi.ByokInput{
		BaseUrl: "https://open.bigmodel.cn", Path: "/api/paas/v4", Endpoint: "/chat/completions",
		Protocol: httpapi.ByokProtocolOpenaiChat, ModelId: "vendor/model",
	}
	fullAddress := &httpapi.ByokInput{
		BaseUrl: "https://gw.example.com/full", Protocol: httpapi.ByokProtocolAnthropic, ModelId: "vendor/model",
	}
	with := func(change func(*httpapi.ByokInput)) *httpapi.ByokInput {
		changed := *byok
		change(&changed)
		return &changed
	}
	blankURL := with(func(b *httpapi.ByokInput) { b.BaseUrl = "  " })
	for _, test := range []struct {
		name    string
		request httpapi.ModelSourceSwitchRequest
		valid   bool
	}{
		{"remove connection", httpapi.ModelSourceSwitchRequest{Mode: "byok", ForgetSelfHosted: new(true)}, true},
		{"removal with switch", httpapi.ModelSourceSwitchRequest{Mode: "byok", Byok: byok, ForgetSelfHosted: new(true)}, false},
		{"independent Kit", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeLocal, Runtime: &pi, SelfHosted: with(func(b *httpapi.ByokInput) { b.ModelId = "qwen3-4b:Q4_K_M" }), KitAudio: new(true)}, true},
		{"compatible endpoint", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &pi, SelfHosted: byok}, true},
		{"mixed endpoints", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, SelfHosted: byok, Byok: byok}, false},
		{"hosted on subscription", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &claude, SelfHosted: byok}, false},
		{"hosted with native runtime", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, SelfHosted: byok}, false},
		{"audio on ordinary endpoint", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, SelfHosted: byok, KitAudio: new(true)}, false},
		{"byok", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: byok}, true},
		{"byok on pi", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &pi, Byok: byok}, true},
		{"byok without runtime", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Byok: byok}, true},
		{"byok without endpoint", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude}, false},
		{"byok blank URL", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: blankURL}, false},
		{"byok full address", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: fullAddress}, true},
		{"byok path without slash", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: with(func(b *httpapi.ByokInput) { b.Path = "v1" })}, false},
		{"byok path with trailing slash", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: with(func(b *httpapi.ByokInput) { b.Path = "/v1/" })}, false},
		{"byok endpoint with host", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: with(func(b *httpapi.ByokInput) { b.Endpoint = "//evil.example.com/x" })}, false},
		{"byok endpoint with query", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: with(func(b *httpapi.ByokInput) { b.Endpoint = "/chat?x=1" })}, false},
		{"byok unknown protocol", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: with(func(b *httpapi.ByokInput) { b.Protocol = "gemini" })}, false},
		{"subscription", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &claude}, true},
		{"subscription on antigravity", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &antigravity}, true},
		{"subscription on pi", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &pi}, false},
		{"subscription with endpoint", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &claude, Byok: byok}, false},
		{"local", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeLocal, LocalModelId: &model}, true},
		{"local on claude", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeLocal, Runtime: &claude}, false},
		{"local bad model", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeLocal, LocalModelId: &badModel}, false},
		{"unknown runtime", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &unknown, Byok: byok}, false},
		{"unknown mode", httpapi.ModelSourceSwitchRequest{Mode: "cloud", Runtime: &claude}, false},
	} {
		if got := validModelSourceSwitch(test.request); got != test.valid {
			t.Errorf("%s: valid=%v, want %v", test.name, got, test.valid)
		}
	}
}

func TestModelSourceRefusalCodesMapRoomErrors(t *testing.T) {
	for _, computerCode := range []string{"LOAD_NO_ROOM", "MEMORY_INSUFFICIENT"} {
		got, ok := modelSourceRefusalCodes[computerCode]
		if !ok || got != httpapi.ModelSourceErrorCodeLocalModelNoRoom {
			t.Fatalf("%s mapped to %q (ok=%v), want %q", computerCode, got, ok, httpapi.ModelSourceErrorCodeLocalModelNoRoom)
		}
	}
	if got := modelSourceRefusalCodes["MODEL_SOURCE_EXPIRED"]; got != httpapi.ModelSourceErrorCodeModelSourceUnconfirmed {
		t.Fatalf("MODEL_SOURCE_EXPIRED mapped to %q, want %q", got, httpapi.ModelSourceErrorCodeModelSourceUnconfirmed)
	}
	if modelSourceErrorMessages[httpapi.ModelSourceErrorCodeLocalModelNoRoom] == "" {
		t.Fatal("LOCAL_MODEL_NO_ROOM has no message")
	}
}

func TestModelSourceSwitchOnlyRuntimeScopesByokAndLocalToPi(t *testing.T) {
	if got := modelSourceSwitchOnlyRuntime(httpapi.ModelSourceModeByok, true); got != "pi" {
		t.Fatalf("direct-Pi byok scope = %q, want pi", got)
	}
	if got := modelSourceSwitchOnlyRuntime(httpapi.ModelSourceModeLocal, true); got != "pi" {
		t.Fatalf("direct-Pi local scope = %q, want pi", got)
	}
	if got := modelSourceSwitchOnlyRuntime(httpapi.ModelSourceModeSubscription, true); got != "" {
		t.Fatalf("direct-Pi subscription scope = %q, want empty", got)
	}
	if got := modelSourceSwitchOnlyRuntime(httpapi.ModelSourceModeByok, false); got != "" {
		t.Fatalf("legacy byok scope = %q, want empty", got)
	}
	if got := modelSourceSwitchOnlyRuntime(httpapi.ModelSourceModeLocal, false); got != "" {
		t.Fatalf("legacy local scope = %q, want empty", got)
	}

	claude := httpapi.ModelSourceRuntimeClaude
	byokAnthropic := &httpapi.ByokInput{
		BaseUrl: "https://api.example.com", Path: "/v1", Endpoint: "/messages",
		Protocol: httpapi.ByokProtocolAnthropic, ModelId: "claude-sonnet",
	}
	if got := modelSourceCommandRuntime(httpapi.ModelSourceSwitchRequest{
		Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: byokAnthropic,
	}, true); got == nil || *got != httpapi.ModelSourceRuntimePi {
		t.Fatalf("direct-Pi BYOK commandRuntime = %v, want pi", got)
	}
	if got := modelSourceCommandRuntime(httpapi.ModelSourceSwitchRequest{
		Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: byokAnthropic,
	}, false); got == nil || *got != httpapi.ModelSourceRuntimeClaude {
		t.Fatalf("legacy BYOK commandRuntime = %v, want claude", got)
	}
	if got := modelSourceCommandRuntime(httpapi.ModelSourceSwitchRequest{
		Mode: httpapi.ModelSourceModeByok, Byok: byokAnthropic,
	}, false); got == nil || *got != httpapi.ModelSourceRuntimeClaude {
		t.Fatalf("legacy BYOK omitted runtime commandRuntime = %v, want claude", got)
	}
}

func TestWriteModelSourceFailureMapsByokGatewayFailedWithComputerDetail(t *testing.T) {
	gin.SetMode(gin.TestMode)
	application := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	run := func(err error) (int, httpapi.ErrorResponse) {
		t.Helper()
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Set("request_id", "req_model_source_test")
		application.writeModelSourceFailure(c, "computer_1", "apply", err)
		var body httpapi.ErrorResponse
		if decErr := json.Unmarshal(recorder.Body.Bytes(), &body); decErr != nil {
			t.Fatalf("decode response %s: %v", recorder.Body.String(), decErr)
		}
		return recorder.Code, body
	}

	gatewayDetail := "cannot record Bifrost process identity ([Errno 1] Operation not permitted: '/bin/ps'); stopped it"
	status, body := run(&roomagent.ModelSourceError{Code: "BYOK_GATEWAY_FAILED", Message: gatewayDetail})
	if status != http.StatusBadGateway || body.Error.Code != "BYOK_GATEWAY_FAILED" || body.Error.Message != gatewayDetail {
		t.Fatalf("BYOK_GATEWAY_FAILED with detail: status=%d body=%+v", status, body)
	}
	if body.Error.Details == nil || len(*body.Error.Details) != 1 ||
		(*body.Error.Details)[0].Field != "gateway" || (*body.Error.Details)[0].Reason != gatewayDetail {
		t.Fatalf("BYOK_GATEWAY_FAILED details=%+v", body.Error.Details)
	}

	// Empty or overlong Computer messages fall back to TeamHub's summary without
	// emitting a gateway detail entry.
	for name, msg := range map[string]string{
		"empty":    "   ",
		"overlong": strings.Repeat("x", maxComputerMessageLength+1),
	} {
		status, body = run(&roomagent.ModelSourceError{Code: "BYOK_GATEWAY_FAILED", Message: msg})
		if status != http.StatusBadGateway || body.Error.Code != "BYOK_GATEWAY_FAILED" ||
			body.Error.Message != "The Computer could not configure its local BYOK gateway" ||
			body.Error.Details != nil {
			t.Fatalf("BYOK_GATEWAY_FAILED (%s): status=%d body=%+v", name, status, body)
		}
	}

	endpointDetail := "https://api.kimi.com/coding/v1/chat/completions rejected the API key (HTTP 401)."
	status, body = run(&roomagent.ModelSourceError{Code: "BYOK_AUTH_FAILED", Message: endpointDetail})
	if status != http.StatusConflict || body.Error.Code != "BYOK_AUTH_FAILED" ||
		body.Error.Message != endpointDetail || body.Error.Details != nil {
		t.Fatalf("BYOK_AUTH_FAILED: status=%d body=%+v", status, body)
	}

	status, body = run(&roomagent.ModelSourceError{
		Code:    "MODEL_SOURCE_FAILED",
		Message: "The Computer could not switch to the requested local model.",
	})
	if status != http.StatusBadGateway || body.Error.Code != "MODEL_SOURCE_FAILED" ||
		body.Error.Message != modelSourceErrorMessages[httpapi.ModelSourceErrorCodeModelSourceFailed] ||
		body.Error.Details != nil {
		t.Fatalf("MODEL_SOURCE_FAILED refusal: status=%d body=%+v", status, body)
	}

	status, body = run(&roomagent.ModelSourceError{Code: "UNEXPECTED_INTERNAL", Message: "private stack trace"})
	if status != http.StatusBadGateway || body.Error.Code != "MODEL_SOURCE_FAILED" ||
		body.Error.Message != modelSourceErrorMessages[httpapi.ModelSourceErrorCodeModelSourceFailed] ||
		body.Error.Details != nil {
		t.Fatalf("unknown refusal: status=%d body=%+v", status, body)
	}
}

func TestWriteModelSourceFailureClassifiesTimeoutsCancelsAndRedactsAllowedMessages(t *testing.T) {
	gin.SetMode(gin.TestMode)
	a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}

	run := func(cancelReq bool, err error) (int, httpapi.ErrorResponse) {
		t.Helper()
		w := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(w)
		c.Set("request_id", "req_model_source_test")
		reqCtx, cancel := context.WithCancel(context.Background())
		if cancelReq {
			cancel()
		} else {
			defer cancel()
		}
		c.Request = httptest.NewRequest(http.MethodPost, "/model-source", nil).WithContext(reqCtx)
		a.writeModelSourceFailure(c, "computer_1", "models", err)
		var body httpapi.ErrorResponse
		if decErr := json.Unmarshal(w.Body.Bytes(), &body); decErr != nil {
			t.Fatalf("decode response %q: %v", w.Body.String(), decErr)
		}
		return w.Code, body
	}

	if status, body := run(false, context.DeadlineExceeded); status != http.StatusGatewayTimeout || body.Error.Code != string(httpapi.ModelSourceErrorCodeModelSourceUnconfirmed) {
		t.Fatalf("deadline exceeded -> %d %+v", status, body)
	}
	if status, body := run(true, context.Canceled); status != http.StatusGatewayTimeout || body.Error.Code != string(httpapi.ModelSourceErrorCodeModelSourceUnconfirmed) {
		t.Fatalf("client cancel -> %d %+v", status, body)
	}
	if status, body := run(false, context.Canceled); status != http.StatusServiceUnavailable || body.Error.Code != string(httpapi.ModelSourceErrorCodeModelSourceServiceUnavailable) {
		t.Fatalf("unexpected backend cancel -> %d %+v", status, body)
	}
	if status, body := run(false, &roomagent.ModelSourceError{Code: "MODEL_SOURCE_EXPIRED"}); status != http.StatusGatewayTimeout || body.Error.Code != string(httpapi.ModelSourceErrorCodeModelSourceUnconfirmed) {
		t.Fatalf("MODEL_SOURCE_EXPIRED -> %d %+v", status, body)
	}
	status, body := run(false, &roomagent.ModelSourceError{
		Code:    "BYOK_GATEWAY_FAILED",
		Message: `Operation not permitted: '/bin/ps' reading '/home/alice/.local/share/localmodels/state.json', ~/secret.key, and C:\Users\alice\secret.key calling https://user:pass@api.example.com/v1/models?api_key=sk-1234567890abcdef123456 with Bearer tok_secret`,
	})
	if status != http.StatusBadGateway || body.Error.Code != string(httpapi.ModelSourceErrorCodeByokGatewayFailed) {
		t.Fatalf("redacted BYOK_GATEWAY_FAILED -> %d %+v", status, body)
	}
	if body.Error.Details == nil || len(*body.Error.Details) != 1 || (*body.Error.Details)[0].Field != "gateway" || (*body.Error.Details)[0].Reason != body.Error.Message {
		t.Fatalf("expected scrubbed gateway detail, got %+v", body.Error.Details)
	}
	for _, leaked := range []string{"/home/alice", "~/secret.key", `C:\Users\alice`, "user:pass", "sk-1234567890abcdef123456", "api_key=", "tok_secret"} {
		if strings.Contains(body.Error.Message, leaked) {
			t.Fatalf("BYOK_GATEWAY_FAILED leaked %q in %q", leaked, body.Error.Message)
		}
	}
	if !strings.Contains(body.Error.Message, "'/bin/ps'") {
		t.Fatalf("BYOK_GATEWAY_FAILED redacted benign binary path '/bin/ps' in %q", body.Error.Message)
	}
}

func TestModelSourceRejectsCloudSelectorForPrivateServer(t *testing.T) {
	req := httpapi.ModelSourceSwitchRequest{Mode: "byok", SelfHosted: &httpapi.ByokInput{ModelId: "org/private"}}
	status := nodeservicesinternal.ModelSourceStatus{Mode: "byok", Runtime: "pi", RuntimeModel: "localmodels-byok/org/private", SelfHosted: &nodeservicesinternal.SelfHostedStatus{Active: true, Endpoint: nodeservicesinternal.ByokSummary{ModelId: new("org/private")}}}
	if matchesHostedSelection(req, status) {
		t.Fatal("accepted cloud provider with the same model ID")
	}
	status.RuntimeModel = "localmodels-byok-studio/org/private"
	if !matchesHostedSelection(req, status) {
		t.Fatal("refused private model")
	}
	status.RuntimeModel = "localmodels-byok-studio/other"
	if matchesHostedSelection(req, status) {
		t.Fatal("accepted a different model")
	}
}

func TestModelSourceMultiModelByokValidationAndPreservation(t *testing.T) {
	base := httpapi.ByokInput{
		BaseUrl:  "https://router.example.com",
		Path:     "/v1",
		Endpoint: "/chat/completions",
		Protocol: httpapi.ByokProtocolOpenaiChat,
		ModelId:  "openai/gpt-5",
	}
	validIDs := []string{"openai/gpt-5", "anthropic/claude-sonnet-4-5"}
	base.ModelIds = &validIDs
	if !validByokInput(base) {
		t.Fatal("rejected valid multi-model ByokInput")
	}
	for _, bad := range [][]string{
		{},
		{"anthropic/claude-sonnet-4-5"},
		{"openai/gpt-5", "openai/gpt-5"},
		{"openai/gpt-5", "   "},
	} {
		candidate := base
		ids := bad
		candidate.ModelIds = &ids
		if validByokInput(candidate) {
			t.Fatalf("accepted invalid model_ids %v", bad)
		}
	}
	kitReq := httpapi.ModelSourceSwitchRequest{
		Mode:       httpapi.ModelSourceModeLocal,
		SelfHosted: &base,
	}
	if validModelSourceSwitch(kitReq) {
		t.Fatal("accepted multi-model model_ids for remote Kit")
	}
	hostedReq := httpapi.ModelSourceSwitchRequest{
		Mode:       httpapi.ModelSourceModeByok,
		SelfHosted: &base,
	}
	if !validModelSourceSwitch(hostedReq) {
		t.Fatal("rejected multi-model model_ids for ordinary self-hosted server")
	}

	byokReq := httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Byok: &base}
	byokStatus := nodeservicesinternal.ModelSourceStatus{
		Mode:         "byok",
		Runtime:      "pi",
		RuntimeModel: "localmodels-byok/openai/gpt-5",
		Byok: nodeservicesinternal.ByokSummary{
			Configured: true,
			KeySaved:   true,
			BaseUrl:    new("https://router.example.com"),
			Path:       new("/v1"),
			Endpoint:   new("/chat/completions"),
			Protocol:   new(nodeservicesinternal.ByokProtocolOpenaiChat),
			ModelId:    new("openai/gpt-5"),
			ModelIds:   &validIDs,
		},
	}
	base.ReuseSavedKey = new(true)
	preserved := preservedEndpointSelectors(byokReq, byokStatus)
	if len(preserved) != 2 || preserved[0] != "localmodels-byok/openai/gpt-5" || preserved[1] != "localmodels-byok/anthropic/claude-sonnet-4-5" {
		t.Fatalf("preservedEndpointSelectors = %v", preserved)
	}
	beforeApply := unchangedEndpointPreservedSelectors(byokReq, byokStatus)
	if len(beforeApply) != 2 || beforeApply[1] != "localmodels-byok/anthropic/claude-sonnet-4-5" {
		t.Fatalf("unchangedEndpointPreservedSelectors = %v", beforeApply)
	}
	skipAfter := postApplySkipActiveWorkSelectors(byokReq, byokStatus, byokStatus)
	if len(skipAfter) != 2 || skipAfter[0] != "localmodels-byok/openai/gpt-5" || skipAfter[1] != "localmodels-byok/anthropic/claude-sonnet-4-5" {
		t.Fatalf("postApplySkipActiveWorkSelectors = %v", skipAfter)
	}

	// Endpoint mutations (rotating API key, dropping saved key, changing URL,
	// path, endpoint, protocol, or mode) must NOT skip active-run checks or
	// termination, while still allowing post-termination binding preservation.
	for name, mutatedReq := range map[string]httpapi.ModelSourceSwitchRequest{
		"rotated api key": func() httpapi.ModelSourceSwitchRequest {
			cp := base
			cp.ApiKey = new("sk-rotated")
			return httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Byok: &cp}
		}(),
		"cleared saved key": func() httpapi.ModelSourceSwitchRequest {
			cp := base
			cp.ReuseSavedKey = nil
			return httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Byok: &cp}
		}(),
		"changed base url": func() httpapi.ModelSourceSwitchRequest {
			cp := base
			cp.BaseUrl = "https://other-router.example.com"
			return httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Byok: &cp}
		}(),
		"changed path": func() httpapi.ModelSourceSwitchRequest {
			cp := base
			cp.Path = "/v2"
			return httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Byok: &cp}
		}(),
		"changed endpoint": func() httpapi.ModelSourceSwitchRequest {
			cp := base
			cp.Endpoint = "/responses"
			return httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Byok: &cp}
		}(),
		"changed protocol": func() httpapi.ModelSourceSwitchRequest {
			cp := base
			cp.Protocol = httpapi.ByokProtocolOpenaiResponses
			return httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Byok: &cp}
		}(),
	} {
		if got := unchangedEndpointPreservedSelectors(mutatedReq, byokStatus); len(got) != 0 {
			t.Fatalf("%s: expected empty pre-apply skip list, got %v", name, got)
		}
		if got := postApplySkipActiveWorkSelectors(mutatedReq, byokStatus, byokStatus); len(got) != 0 {
			t.Fatalf("%s: expected empty post-apply skip list, got %v", name, got)
		}
		if got := preservedEndpointSelectors(mutatedReq, byokStatus); len(got) != 2 {
			t.Fatalf("%s: expected preserved bindings after termination, got %v", name, got)
		}
	}
	localStatus := byokStatus
	localStatus.Mode = "local"
	if got := postApplySkipActiveWorkSelectors(byokReq, localStatus, byokStatus); len(got) != 0 {
		t.Fatalf("mode change local->byok: expected empty skip list, got %v", got)
	}

	// Shrinking an unchanged multi-model BYOK endpoint from 2 models to 1 must
	// still skip active-run checks for the kept model so active Agents on it are
	// not blocked with 409 AGENT_HAS_ACTIVE_RUNS.
	shrinkToPrimary := base
	shrinkToPrimary.ModelIds = nil
	shrinkReq := httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Byok: &shrinkToPrimary}
	shrinkAfter := byokStatus
	shrinkAfter.Byok.ModelIds = nil
	if got := unchangedEndpointPreservedSelectors(shrinkReq, byokStatus); len(got) != 1 || got[0] != "localmodels-byok/openai/gpt-5" {
		t.Fatalf("shrink 2->1 pre-apply = %v, want [localmodels-byok/openai/gpt-5]", got)
	}
	if got := postApplySkipActiveWorkSelectors(shrinkReq, byokStatus, shrinkAfter); len(got) != 1 || got[0] != "localmodels-byok/openai/gpt-5" {
		t.Fatalf("shrink 2->1 post-apply = %v, want [localmodels-byok/openai/gpt-5]", got)
	}

	// Shrinking regular BYOK to the secondary model preserves the kept model,
	// whereas shrinking self-hosted to a different primary model changes the
	// provider hash and must not skip active-run checks.
	shrinkToSecondary := base
	shrinkToSecondary.ModelId = "anthropic/claude-sonnet-4-5"
	shrinkToSecondary.ModelIds = nil
	if got := unchangedEndpointPreservedSelectors(httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Byok: &shrinkToSecondary}, byokStatus); len(got) != 1 || got[0] != "localmodels-byok/anthropic/claude-sonnet-4-5" {
		t.Fatalf("regular BYOK shrink to secondary = %v", got)
	}
	hostedStatus := nodeservicesinternal.ModelSourceStatus{
		Mode:         "byok",
		Runtime:      "pi",
		RuntimeModel: "localmodels-byok-studio/openai/gpt-5",
		SelfHosted: &nodeservicesinternal.SelfHostedStatus{
			Active:   true,
			Kit:      false,
			Endpoint: byokStatus.Byok,
		},
	}
	if got := unchangedEndpointPreservedSelectors(httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, SelfHosted: &shrinkToPrimary}, hostedStatus); len(got) != 1 || got[0] != "localmodels-byok-studio/openai/gpt-5" {
		t.Fatalf("self-hosted shrink keeping primary = %v", got)
	}
	if got := unchangedEndpointPreservedSelectors(httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, SelfHosted: &shrinkToSecondary}, hostedStatus); len(got) != 0 {
		t.Fatalf("self-hosted shrink changing primary must not skip active work, got %v", got)
	}

	// Expanding [A, B] -> [A, B, C] only skips active work for models that were
	// already enabled before the switch.
	expanded := base
	expandedIDs := []string{"openai/gpt-5", "anthropic/claude-sonnet-4-5", "qwen/qwen3-coder"}
	expanded.ModelIds = &expandedIDs
	if got := unchangedEndpointPreservedSelectors(httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Byok: &expanded}, byokStatus); len(got) != 2 {
		t.Fatalf("expanded unchanged selectors = %v, want 2 previously enabled models", got)
	}
}
