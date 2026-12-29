package roomagent

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	agentapi "github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

func TestLocalModelsImportRequestTimeoutExceedsAgentServiceBudget(t *testing.T) {
	// Node Services allows 45s for local-model import and relink commands; TeamHub
	// must keep headroom above 45s so timeouts return 504 LOCAL_IMPORT_TIMEOUT.
	if localModelsImportRequestTimeout <= 45*time.Second {
		t.Fatalf("localModelsImportRequestTimeout = %v, want headroom above 45s import/relink budget", localModelsImportRequestTimeout)
	}
	gateway, err := NewHTTPGateway("http://127.0.0.1:4101", "svc-token", &http.Client{Timeout: 5 * time.Second})
	if err != nil {
		t.Fatalf("NewHTTPGateway failed: %v", err)
	}
	if gateway.localModelsImportClient == nil {
		t.Fatal("expected dedicated localModelsImportClient to be initialized")
	}
	rawClient, ok := gateway.localModelsImportClient.ClientInterface.(*agentapi.Client)
	if !ok {
		t.Fatalf("unexpected generated client type %T", gateway.localModelsImportClient.ClientInterface)
	}
	httpClient, ok := rawClient.Client.(*http.Client)
	if !ok {
		t.Fatalf("unexpected underlying http client type %T", rawClient.Client)
	}
	if httpClient.Timeout != localModelsImportRequestTimeout {
		t.Fatalf("localModelsImportClient timeout = %v, want %v", httpClient.Timeout, localModelsImportRequestTimeout)
	}
}

func TestHTTPGatewayLocalModelsImportErrorMapping(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/tenants/tenant-1/owners/owner-1/local-computers/comp-1/local-models/local-import/import":
			w.WriteHeader(http.StatusGatewayTimeout)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":      "LOCAL_IMPORT_TIMEOUT",
					"message":   "Import timed out",
					"retryable": true,
				},
			})
		case "/v1/tenants/tenant-1/owners/owner-1/local-computers/comp-1/local-models/local-import/discover":
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":       "invalid_request",
					"message":    "display_name is invalid",
					"request_id": "req-1",
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	gateway, err := NewHTTPGateway(server.URL, "svc-token", server.Client())
	if err != nil {
		t.Fatalf("NewHTTPGateway failed: %v", err)
	}
	target := LocalComputerTarget{TenantID: "tenant-1", OwnerActorID: "owner-1", ComputerID: "comp-1"}

	_, err = gateway.ImportLocalModel(context.Background(), target, agentapi.LocalModelImportRequest{
		PrimaryPath: "/models/big.gguf",
	})
	var importErr *LocalModelImportError
	if !errors.As(err, &importErr) || importErr.Status != http.StatusGatewayTimeout || importErr.Code != "LOCAL_IMPORT_TIMEOUT" || !importErr.Retryable {
		t.Fatalf("expected 504 LOCAL_IMPORT_TIMEOUT retryable=true, got %v", err)
	}

	_, err = gateway.DiscoverLocalModels(context.Background(), target, agentapi.LocalModelImportDiscoverRequest{})
	if !errors.As(err, &importErr) || importErr.Status != http.StatusBadRequest || importErr.Code != "INVALID_REQUEST" {
		t.Fatalf("expected 400 INVALID_REQUEST, got %v", err)
	}
}
