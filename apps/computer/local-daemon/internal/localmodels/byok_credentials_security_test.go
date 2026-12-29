package localmodels

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func writeTamperedByokFile(t *testing.T, stateDir string, doc map[string]any) {
	t.Helper()
	if err := privatefs.EnsureDir(stateDir); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, byokCredentialsFileName), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func validByokDoc() map[string]any {
	return map[string]any{
		"schema":         byokCredentialsSchema,
		"protocol":       "openai-chat",
		"base_url":       "https://api.openai.com",
		"path":           "/v1",
		"endpoint":       "/chat/completions",
		"api_key":        "sk-valid-test-key",
		"model_id":       "gpt-4o",
		"context_window": 128000,
		"key_saved":      true,
	}
}

func TestLoadByokCredentialsRejectsTamperedOnDiskConfig(t *testing.T) {
	t.Run("valid control loads cleanly", func(t *testing.T) {
		stateDir := t.TempDir()
		writeTamperedByokFile(t, stateDir, validByokDoc())

		creds, err := LoadByokCredentials(stateDir)
		if err != nil {
			t.Fatalf("LoadByokCredentials(valid control) failed: %v", err)
		}
		if creds == nil || creds.BaseURL != "https://api.openai.com" || creds.Path != "/v1" || creds.Endpoint != "/chat/completions" || creds.ModelID != "gpt-4o" {
			t.Fatalf("unexpected loaded credentials: %+v", creds)
		}
	})

	cases := []struct {
		name        string
		mutate      func(doc map[string]any)
		wantMsgPart string
	}{
		{
			name: "cloud metadata SSRF IPv4 base_url",
			mutate: func(doc map[string]any) {
				doc["base_url"] = "http://169.254.169.254"
			},
		},
		{
			name: "cloud metadata SSRF hostname base_url",
			mutate: func(doc map[string]any) {
				doc["base_url"] = "http://metadata.google.internal"
			},
		},
		{
			name: "plain HTTP public host base_url",
			mutate: func(doc map[string]any) {
				doc["base_url"] = "http://api.openai.com"
			},
		},
		{
			name: "embedded credentials in base_url",
			mutate: func(doc map[string]any) {
				doc["base_url"] = "https://user:pass@api.openai.com"
			},
		},
		{
			name: "v1 schema metadata SSRF upstream_url",
			mutate: func(doc map[string]any) {
				doc["schema"] = byokCredentialsV1Schema
				delete(doc, "base_url")
				delete(doc, "path")
				delete(doc, "endpoint")
				doc["upstream_url"] = "http://169.254.169.254/latest"
			},
		},
		{
			name: "cross-host protocol-relative path",
			mutate: func(doc map[string]any) {
				doc["path"] = "//evil.example.com/v1"
			},
		},
		{
			name: "query-injected path",
			mutate: func(doc map[string]any) {
				doc["path"] = "/v1?redirect=evil"
			},
		},
		{
			name: "backslash path escape",
			mutate: func(doc map[string]any) {
				doc["path"] = `/v1\evil`
			},
		},
		{
			name: "relative path without leading slash",
			mutate: func(doc map[string]any) {
				doc["path"] = "v1/chat"
			},
		},
		{
			name: "cross-host protocol-relative endpoint",
			mutate: func(doc map[string]any) {
				doc["endpoint"] = "//evil.example.com/chat"
			},
		},
		{
			name: "query-injected endpoint",
			mutate: func(doc map[string]any) {
				doc["endpoint"] = "/chat/completions?evil=1"
			},
		},
		{
			name: "fragment-injected endpoint",
			mutate: func(doc map[string]any) {
				doc["endpoint"] = "/chat/completions#frag"
			},
		},
		{
			name: "backslash endpoint escape",
			mutate: func(doc map[string]any) {
				doc["endpoint"] = `/chat\evil`
			},
		},
		{
			name: "backslash traversal model_id",
			mutate: func(doc map[string]any) {
				doc["model_id"] = `..\bad`
			},
			wantMsgPart: "model ID",
		},
		{
			name: "traversal with query model_id",
			mutate: func(doc map[string]any) {
				doc["model_id"] = "../bad?x=1"
			},
			wantMsgPart: "model ID",
		},
		{
			name: "whitespace model_id",
			mutate: func(doc map[string]any) {
				doc["model_id"] = "bad model"
			},
			wantMsgPart: "model ID",
		},
		{
			name: "newline injection model_id",
			mutate: func(doc map[string]any) {
				doc["model_id"] = "bad\nmodel"
			},
			wantMsgPart: "model ID",
		},
		{
			name: "empty model_id",
			mutate: func(doc map[string]any) {
				doc["model_id"] = ""
			},
			wantMsgPart: "model ID",
		},
		{
			name: "oversized model_id",
			mutate: func(doc map[string]any) {
				doc["model_id"] = strings.Repeat("a", 257)
			},
			wantMsgPart: "model ID",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			stateDir := t.TempDir()
			doc := validByokDoc()
			tc.mutate(doc)
			writeTamperedByokFile(t, stateDir, doc)

			creds, err := LoadByokCredentials(stateDir)
			if creds != nil {
				t.Fatalf("expected nil credentials for tampered config, got %+v", creds)
			}
			if err == nil {
				t.Fatal("LoadByokCredentials accepted tampered config, want BYOK_INVALID_CONFIG")
			}
			var msErr *ModelSourceError
			if !errors.As(err, &msErr) {
				t.Fatalf("error type = %T (%v), want *ModelSourceError", err, err)
			}
			if msErr.Code != "BYOK_INVALID_CONFIG" {
				t.Fatalf("ModelSourceError.Code = %q, want %q", msErr.Code, "BYOK_INVALID_CONFIG")
			}
			if tc.wantMsgPart != "" && !strings.Contains(msErr.Message, tc.wantMsgPart) {
				t.Fatalf("ModelSourceError.Message = %q, want substring %q", msErr.Message, tc.wantMsgPart)
			}
		})
	}

	t.Run("tampering after cached valid load fails closed on reload", func(t *testing.T) {
		stateDir := t.TempDir()
		writeTamperedByokFile(t, stateDir, validByokDoc())

		creds, err := LoadByokCredentials(stateDir)
		if err != nil || creds == nil {
			t.Fatalf("initial valid LoadByokCredentials = (%+v, %v)", creds, err)
		}

		// Replace the file atomically so inode and size change relative to the cached stat.
		tampered := validByokDoc()
		tampered["base_url"] = "http://169.254.169.254"
		raw, err := json.Marshal(tampered)
		if err != nil {
			t.Fatal(err)
		}
		tmpPath := filepath.Join(stateDir, "byok.json.tampered")
		if err := os.WriteFile(tmpPath, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(tmpPath, filepath.Join(stateDir, byokCredentialsFileName)); err != nil {
			t.Fatal(err)
		}

		reloaded, err := LoadByokCredentials(stateDir)
		if reloaded != nil || err == nil {
			t.Fatalf("reload after on-disk tamper = (%+v, %v), want BYOK_INVALID_CONFIG", reloaded, err)
		}
		var msErr *ModelSourceError
		if !errors.As(err, &msErr) || msErr.Code != "BYOK_INVALID_CONFIG" {
			t.Fatalf("reload error = %T (%v), want *ModelSourceError with BYOK_INVALID_CONFIG", err, err)
		}
	})
}
