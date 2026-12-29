package native

import (
	"encoding/json"
	"errors"
	"os/exec"
	"strings"
	"testing"
)

func TestProbePiProtocolAndModelsPreservesExitErrorAndStderr(t *testing.T) {
	t.Run("exit_code_and_stderr", func(t *testing.T) {
		inv := fixtureInvocation(t, "print", map[string]string{
			"FIXTURE_STDERR": "error: unexpected argument; api_key=sk-secret-value\n",
			"FIXTURE_EXIT":   "7",
		})
		result, err := ProbePiProtocolAndModels(t.Context(), inv)
		if result.ProtocolVerified {
			t.Fatalf("ProtocolVerified = true, want false (result=%+v, err=%v)", result, err)
		}
		if !errors.Is(err, errPiProtocolIncompatible) {
			t.Fatalf("err = %v, want errors.Is(errPiProtocolIncompatible)", err)
		}
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) || exitErr.ExitCode() != 7 {
			t.Fatalf("err = %v, want *exec.ExitError with exit code 7", err)
		}
		if want := "error: unexpected argument; api_key=sk-secret-value"; result.Stderr != want {
			t.Fatalf("Stderr = %q, want %q", result.Stderr, want)
		}
	})

	t.Run("stderr_bounded_to_tail", func(t *testing.T) {
		const marker = "TAIL_DIAGNOSTIC_MARKER"
		noisy := strings.Repeat("a", catalogStderrLimit+2048) + marker + "\n"
		inv := fixtureInvocation(t, "print", map[string]string{
			"FIXTURE_STDERR": noisy,
			"FIXTURE_EXIT":   "5",
		})
		result, err := ProbePiProtocolAndModels(t.Context(), inv)
		if err == nil || result.ProtocolVerified {
			t.Fatalf("result = %+v, err = %v; want failure", result, err)
		}
		if len(result.Stderr) > catalogStderrLimit {
			t.Fatalf("len(Stderr) = %d, exceeds limit %d", len(result.Stderr), catalogStderrLimit)
		}
		if !strings.HasSuffix(result.Stderr, marker) {
			t.Fatalf("Stderr did not retain tail marker %q: len=%d", marker, len(result.Stderr))
		}
	})
}

func TestPiCatalogListReturnsAllEnabledByokModels(t *testing.T) {
	state := piCatalogState{
		Model:         piCatalogModel{Provider: "localmodels-byok", ID: "openai/gpt-5"},
		ThinkingLevel: "low",
	}
	entries := []json.RawMessage{
		json.RawMessage(`{"provider":"localmodels-byok","id":"openai/gpt-5","name":"openai/gpt-5","reasoning":true,"contextWindow":200000,"thinkingLevelMap":{"off":null,"minimal":null,"low":"low","medium":"medium","high":"high"}}`),
		json.RawMessage(`{"provider":"localmodels-byok","id":"anthropic/claude-sonnet-4-5","name":"anthropic/claude-sonnet-4-5","reasoning":true,"contextWindow":128000,"thinkingLevelMap":{"off":"none","minimal":null,"low":"low","medium":null,"high":"high"}}`),
		json.RawMessage(`{"provider":"localmodels-byok-0123456789abcdef01234567","id":"vllm/qwen3","name":"vllm/qwen3","reasoning":false,"contextWindow":65536}`),
		json.RawMessage(`{"provider":"openai","id":"unmanaged-model","name":"Unmanaged","reasoning":false,"contextWindow":128000}`),
	}
	list, err := piCatalogList(state, entries)
	if err != nil {
		t.Fatalf("piCatalogList: %v", err)
	}
	if len(list.Models) != 3 {
		t.Fatalf("len(Models) = %d, want 3: %+v", len(list.Models), list.Models)
	}
	if list.Models[0].ID != "localmodels-byok/openai/gpt-5" || !list.Models[0].Default || list.Models[0].ContextWindow != 200000 {
		t.Fatalf("model 0 = %+v", list.Models[0])
	}
	if list.Models[1].ID != "localmodels-byok/anthropic/claude-sonnet-4-5" || list.Models[1].Default || list.Models[1].ContextWindow != 128000 {
		t.Fatalf("model 1 = %+v", list.Models[1])
	}
	if list.Models[2].ID != "localmodels-byok-0123456789abcdef01234567/vllm/qwen3" || list.Models[2].Default || list.Models[2].ContextWindow != 65536 {
		t.Fatalf("model 2 = %+v", list.Models[2])
	}
}
