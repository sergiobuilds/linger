package daemon

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

const fakePiLeaseRpcEnv = "DAEMON_TEST_FAKE_PI_RPC"

func TestMain(m *testing.M) {
	if os.Getenv(fakePiLeaseRpcEnv) == "1" {
		os.Exit(runFakePiLeaseRpc(os.Args[1:]))
	}
	os.Exit(m.Run())
}

func runFakePiLeaseRpc(args []string) int {
	model := "localmodels-lib-qwen/qwen3.5-35b"
	for i := 0; i < len(args); i++ {
		if args[i] == "--model" && i+1 < len(args) {
			model = args[i+1]
			i++
		}
	}
	providerName, modelID, ok := strings.Cut(model, "/")
	if !ok {
		providerName = "localmodels-lib-qwen"
		modelID = model
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	emit := func(v any) { _ = enc.Encode(v) }

	turn := 0
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for scanner.Scan() {
		var cmd struct {
			ID      string `json:"id"`
			Type    string `json:"type"`
			Message string `json:"message"`
		}
		if json.Unmarshal(scanner.Bytes(), &cmd) != nil {
			continue
		}
		switch cmd.Type {
		case "get_state":
			emit(map[string]any{
				"type":    "response",
				"id":      cmd.ID,
				"command": "get_state",
				"success": true,
				"data": map[string]any{
					"sessionId":     "",
					"isStreaming":   false,
					"thinkingLevel": "low",
					"model": map[string]any{
						"provider":      providerName,
						"id":            modelID,
						"reasoning":     true,
						"contextWindow": 65536,
						"maxTokens":     4096,
					},
				},
			})
		case "new_session":
			emit(map[string]any{
				"type":    "response",
				"id":      cmd.ID,
				"command": "new_session",
				"success": true,
				"data":    map[string]any{"cancelled": false},
			})
		case "set_thinking_level":
			emit(map[string]any{
				"type":    "response",
				"id":      cmd.ID,
				"command": "set_thinking_level",
				"success": true,
				"data":    map[string]any{},
			})
		case "prompt":
			turn++
			reply := fmt.Sprintf("pid=%d turn=%d prio=%s msg=%s", os.Getpid(), turn, os.Getenv(native.PiSkydivePriorityEnvKey), cmd.Message)
			emit(map[string]any{
				"type":    "response",
				"id":      cmd.ID,
				"command": "prompt",
				"success": true,
				"data":    map[string]any{"disposition": "started"},
			})
			emit(map[string]any{"type": "agent_start"})
			emit(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
			emit(map[string]any{
				"type": "message_update",
				"assistantMessageEvent": map[string]any{
					"type":  "text_delta",
					"delta": reply,
				},
			})
			emit(map[string]any{
				"type": "message_end",
				"message": map[string]any{
					"role":       "assistant",
					"provider":   providerName,
					"model":      modelID,
					"stopReason": "stop",
					"content":    []any{map[string]any{"type": "text", "text": reply}},
					"usage":      map[string]any{"input": 32, "output": 16},
				},
			})
			emit(map[string]any{"type": "agent_end"})
			emit(map[string]any{"type": "agent_settled"})
		}
	}
	return 0
}

func TestModelInvokeAssignsManagedKitInferencePriority(t *testing.T) {
	tests := []struct {
		name        string
		runtimeType string
		payload     map[string]any
		want        string
	}{
		{
			name:        "stateless non-streaming local kit gets background",
			runtimeType: "pi",
			payload:     map[string]any{"model": "localmodels-lib-qwen/qwen3.5-35b"},
			want:        native.SkydivePriorityBackground,
		},
		{
			name:        "stateless non-streaming remote kit gets background",
			runtimeType: "pi",
			payload:     map[string]any{"model": "localmodels-lib-remote.0123456789abcdef01234567/qwen4"},
			want:        native.SkydivePriorityBackground,
		},
		{
			name:        "background memory-agent non-streaming session_key gets background",
			runtimeType: "pi",
			payload:     map[string]any{"model": "localmodels-lib-qwen/qwen3.5-35b", "session_key": "memory-task/1"},
			want:        native.SkydivePriorityBackground,
		},
		{
			name:        "streaming local kit gets foreground",
			runtimeType: "pi",
			payload:     map[string]any{"model": "localmodels-lib-qwen/qwen3.5-35b", "stream_deltas": true},
			want:        native.SkydivePriorityForeground,
		},
		{
			name:        "streaming voice session warmup gets foreground for turn reuse",
			runtimeType: "pi",
			payload:     map[string]any{"model": "localmodels-lib-qwen/qwen3.5-35b", "session_key": "voice:1", "stream_deltas": true, "warmup": true},
			want:        native.SkydivePriorityForeground,
		},
		{
			name:        "pinned resident session turn gets foreground",
			runtimeType: "pi",
			payload:     map[string]any{"model": "localmodels-lib-qwen/qwen3.5-35b", "session_key": "voice:1", "expected_session_instance_id": "inst-1"},
			want:        native.SkydivePriorityForeground,
		},
		{
			name:        "byok endpoint gets no skydive priority",
			runtimeType: "pi",
			payload:     map[string]any{"model": "localmodels-byok/demo"},
			want:        "",
		},
		{
			name:        "non-pi runtime gets no skydive priority",
			runtimeType: "codex",
			payload:     map[string]any{"model": "localmodels-lib-qwen/qwen3.5-35b"},
			want:        "",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			invoker := newFakeModelInvoker()
			d, stream := modelInvokeFixture(t, invoker)
			command := modelInvokeCommand("invoke-prio", tc.payload)
			command.RuntimeType = tc.runtimeType
			if err := d.handleModelInvoke(context.Background(), stream, command); err != nil {
				t.Fatal(err)
			}
			req := <-invoker.started
			close(invoker.release)
			_ = waitForModelInvoked(t, stream, "invoke-prio")
			if req.InferencePriority != tc.want {
				t.Fatalf("InferencePriority = %q, want %q (model=%q)", req.InferencePriority, tc.want, req.Model)
			}
		})
	}
}

func TestApplyPiBindingSetsForegroundPriorityForManagedKits(t *testing.T) {
	tests := []struct {
		name string
		spec provider.OperationSpec
		want string
	}{
		{
			name: "local_kit_run_gets_foreground",
			spec: provider.OperationSpec{
				Provider: "pi",
				Model:    "localmodels-lib-qwen/qwen3.5-35b",
			},
			want: native.SkydivePriorityForeground,
		},
		{
			name: "remote_kit_via_default_model_gets_foreground",
			spec: provider.OperationSpec{
				Provider:     "pi",
				Model:        "default",
				DefaultModel: "localmodels-lib-remote.0123456789abcdef01234567/qwen4",
			},
			want: native.SkydivePriorityForeground,
		},
		{
			name: "explicit_background_override_is_preserved",
			spec: provider.OperationSpec{
				Provider:          "pi",
				Model:             "localmodels-lib-qwen/qwen3.5-35b",
				InferencePriority: native.SkydivePriorityBackground,
			},
			want: native.SkydivePriorityBackground,
		},
		{
			name: "byok_leaves_priority_empty",
			spec: provider.OperationSpec{
				Provider: "pi",
				Model:    "localmodels-byok/demo",
			},
			want: "",
		},
		{
			name: "non_pi_leaves_priority_empty",
			spec: provider.OperationSpec{
				Provider: "codex",
				Model:    "localmodels-lib-qwen/qwen3.5-35b",
			},
			want: "",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			spec := tc.spec
			applyPiBinding(&spec, localmodels.PiModelBinding{})
			if spec.InferencePriority != tc.want {
				t.Fatalf("InferencePriority = %q, want %q", spec.InferencePriority, tc.want)
			}
		})
	}
}

func TestApplyLocalModelPiProfileDowngradesToBackgroundWhenForegroundLeaseHeld(t *testing.T) {
	tools, err := localtools.New(localtools.Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatalf("localtools.New: %v", err)
	}
	t.Cleanup(func() { _ = tools.Close() })

	d := &Daemon{localTools: tools}
	specIdle := provider.OperationSpec{
		Provider: "pi",
		Model:    "localmodels-lib-qwen/qwen3.5-35b",
	}
	d.applyLocalModelPiProfile(&specIdle)
	if specIdle.InferencePriority != native.SkydivePriorityForeground {
		t.Fatalf("without foreground lease: InferencePriority = %q, want foreground", specIdle.InferencePriority)
	}

	if _, err := d.AcquireExternalForegroundLease(localtools.ExternalForegroundLeaseRequest{
		Action:    "acquire",
		HolderID:  "skydive:1:1",
		OwnerKind: "skydive",
		Mode:      "drive",
		TTLMS:     15_000,
	}); err != nil {
		t.Fatalf("AcquireExternalForegroundLease: %v", err)
	}

	specYielded := provider.OperationSpec{
		Provider: "pi",
		Model:    "localmodels-lib-qwen/qwen3.5-35b",
	}
	d.applyLocalModelPiProfile(&specYielded)
	if specYielded.InferencePriority != native.SkydivePriorityBackground {
		t.Fatalf("with active foreground lease: InferencePriority = %q, want background", specYielded.InferencePriority)
	}

	// Direct applyPiBindingWithLease (used by operation_start_prepare.go run.start)
	// must also downgrade managed kits to background while keeping BYOK empty.
	specRunStart := provider.OperationSpec{
		Provider: "pi",
		Model:    "localmodels-lib-qwen/qwen3.5-35b",
	}
	d.applyPiBindingWithLease(&specRunStart, localmodels.PiModelBinding{})
	if specRunStart.InferencePriority != native.SkydivePriorityBackground {
		t.Fatalf("run.start applyPiBindingWithLease with active lease: InferencePriority = %q, want background", specRunStart.InferencePriority)
	}

	// BYOK models still never receive X-Skydive-Priority even when lease is held.
	specByok := provider.OperationSpec{
		Provider: "pi",
		Model:    "localmodels-byok/demo",
	}
	d.applyLocalModelPiProfile(&specByok)
	if specByok.InferencePriority != "" {
		t.Fatalf("BYOK with active foreground lease: InferencePriority = %q, want empty", specByok.InferencePriority)
	}

	// Stateless streaming calls yield to background under an active foreground
	// lease, while resident interactive sessions (pinned turns or streaming
	// session_key turns such as Voice Mode) preserve foreground priority so
	// lease toggles never kill live resident Pi sessions, and BYOK stays empty.
	for _, tc := range []struct {
		name    string
		payload map[string]any
		want    string
	}{
		{
			name:    "stateless_streaming_managed_kit_downgraded",
			payload: map[string]any{"model": "localmodels-lib-qwen/qwen3.5-35b", "stream_deltas": true},
			want:    native.SkydivePriorityBackground,
		},
		{
			name:    "resident_streaming_warmup_preserves_foreground",
			payload: map[string]any{"model": "localmodels-lib-qwen/qwen3.5-35b", "session_key": "voice:1", "stream_deltas": true, "warmup": true},
			want:    native.SkydivePriorityForeground,
		},
		{
			name:    "pinned_managed_kit_preserves_foreground",
			payload: map[string]any{"model": "localmodels-lib-qwen/qwen3.5-35b", "session_key": "voice:1", "expected_session_instance_id": "inst-1"},
			want:    native.SkydivePriorityForeground,
		},
		{
			name:    "byok_stays_empty_under_lease",
			payload: map[string]any{"model": "localmodels-byok/demo", "stream_deltas": true},
			want:    "",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			invoker := newFakeModelInvoker()
			invokeDaemon, stream := modelInvokeFixture(t, invoker)
			invokeDaemon.localTools = tools
			invokeID := "invoke-" + tc.name
			cmd := modelInvokeCommand(invokeID, tc.payload)
			cmd.RuntimeType = "pi"
			if err := invokeDaemon.handleModelInvoke(context.Background(), stream, cmd); err != nil {
				t.Fatal(err)
			}
			req := <-invoker.started
			close(invoker.release)
			_ = waitForModelInvoked(t, stream, invokeID)
			if req.InferencePriority != tc.want {
				t.Fatalf("InferencePriority = %q, want %q", req.InferencePriority, tc.want)
			}
		})
	}
}

func TestPinnedResidentPiSessionSurvivesForegroundLeaseToggles(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	const model = "localmodels-lib-qwen/qwen3.5-35b"

	for _, startWithLease := range []bool{false, true} {
		name := "off_to_on"
		if startWithLease {
			name = "on_to_off"
		}
		t.Run(name, func(t *testing.T) {
			tools, err := localtools.New(localtools.Options{StateDirectory: t.TempDir()})
			if err != nil {
				t.Fatalf("localtools.New: %v", err)
			}
			t.Cleanup(func() { _ = tools.Close() })

			root := t.TempDir()
			sessions := &provider.PiSessions{Root: filepath.Join(root, "pi-sessions")}
			t.Cleanup(sessions.Close)
			piSpec := localmodels.DirectPiModelSpec{
				Provider: "localmodels-lib-qwen",
				Model:    "qwen3.5-35b",
				PiModel:  model,
				API:      "openai-completions",
				BaseURL:  "http://127.0.0.1:1/v1",
			}
			managedPiDir, _, err := localmodels.SyncLocalPiProfile(root, []localmodels.DirectPiModelSpec{piSpec}, model)
			if err != nil {
				t.Fatalf("SyncLocalPiProfile: %v", err)
			}
			d := &Daemon{
				localTools: tools,
				localModels: &fakeLocalModels{
					managedPiDir: managedPiDir,
					piSpecs:      map[string]localmodels.DirectPiModelSpec{model: piSpec},
				},
				modelInvoker: provider.ModelInvoker{
					TempBase:   root,
					PiSessions: sessions,
					Lookup: func(context.Context, string) (provider.ModelInvokeRuntime, bool, error) {
						return provider.ModelInvokeRuntime{
							ExecutablePath: exe,
							Environment: map[string]string{
								fakePiLeaseRpcEnv: "1",
								"HOME":            root,
							},
						}, true, nil
					},
				},
			}

			if startWithLease {
				if _, err := d.AcquireExternalForegroundLease(localtools.ExternalForegroundLeaseRequest{
					Action:    "acquire",
					HolderID:  "skydive:99:1",
					OwnerKind: "skydive",
					Mode:      "drive",
					TTLMS:     15_000,
				}); err != nil {
					t.Fatalf("AcquireExternalForegroundLease: %v", err)
				}
			}

			turn1 := d.invokeModelWithLease(
				t.Context(),
				nil,
				protocol.Command{RuntimeType: "pi"},
				modelInvokeRequest{
					Model:        model,
					Mode:         provider.ModelInvokeText,
					Instructions: "Voice instructions.",
					Input:        "turn-1",
					SessionKey:   "voice:" + name,
					StreamDeltas: true,
					TimeoutMS:    15_000,
				},
				&modelInvoke{},
				func() {},
			)
			if turn1.Outcome != provider.ModelInvokeCompleted || turn1.SessionInstanceID == "" {
				t.Fatalf("turn1 = %+v, want completed with SessionInstanceID", turn1)
			}

			// Toggle the foreground lease between turn 1 and pinned turn 2.
			if startWithLease {
				d.ReleaseExternalForegroundLease("skydive:99:1")
			} else {
				if _, err := d.AcquireExternalForegroundLease(localtools.ExternalForegroundLeaseRequest{
					Action:    "acquire",
					HolderID:  "skydive:99:2",
					OwnerKind: "skydive",
					Mode:      "drive",
					TTLMS:     15_000,
				}); err != nil {
					t.Fatalf("AcquireExternalForegroundLease: %v", err)
				}
			}

			turn2 := d.invokeModelWithLease(
				t.Context(),
				nil,
				protocol.Command{RuntimeType: "pi"},
				modelInvokeRequest{
					Model:                     model,
					Mode:                      provider.ModelInvokeText,
					Instructions:              "Voice instructions.",
					Input:                     "turn-2",
					SessionKey:                "voice:" + name,
					ExpectedSessionInstanceID: turn1.SessionInstanceID,
					StreamDeltas:              true,
					TimeoutMS:                 15_000,
				},
				&modelInvoke{},
				func() {},
			)
			if turn2.Outcome != provider.ModelInvokeCompleted {
				t.Fatalf("turn2 = %+v, want completed (must not fail with session_mismatch)", turn2)
			}
			if turn2.SessionMismatch {
				t.Fatalf("turn2 unexpectedly flagged SessionMismatch=true across foreground lease toggle")
			}
			if turn2.SessionInstanceID != turn1.SessionInstanceID {
				t.Fatalf("turn2 did not reuse live Pi session: turn1=%q turn2=%q", turn1.SessionInstanceID, turn2.SessionInstanceID)
			}
			pid1, _, _ := strings.Cut(turn1.Text, " ")
			if !strings.HasPrefix(turn2.Text, pid1+" turn=2 prio=foreground") {
				t.Fatalf("turn2 reply = %q, want same resident process (%s) on turn=2 prio=foreground", turn2.Text, pid1)
			}
		})
	}
}
