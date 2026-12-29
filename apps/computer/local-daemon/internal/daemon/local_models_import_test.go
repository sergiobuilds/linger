package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type fakeLocalImportLibrary struct {
	localmodels.Library
	discoverResult wire.LocalModelImportDiscoverResult
	importResult   wire.LocalModelImportResult
	relinkResult   wire.LocalModelRelinkResult
	rootsResult    wire.LocalModelScanRootsResult
	err            error
}

func (f *fakeLocalImportLibrary) DiscoverLocalModels(_ context.Context, _ localmodels.LocalImportDiscoverRequest) (wire.LocalModelImportDiscoverResult, error) {
	return f.discoverResult, f.err
}

func (f *fakeLocalImportLibrary) ImportLocalModel(_ context.Context, _ localmodels.LocalImportRegisterRequest) (wire.LocalModelImportResult, error) {
	return f.importResult, f.err
}

func (f *fakeLocalImportLibrary) RelinkLocalModel(_ context.Context, _ localmodels.LocalImportRelinkRequest) (wire.LocalModelRelinkResult, error) {
	return f.relinkResult, f.err
}

func (f *fakeLocalImportLibrary) ManageLocalScanRoots(_ context.Context, _ string, _ string) (wire.LocalModelScanRootsResult, error) {
	return f.rootsResult, f.err
}

func TestPublishLocalModelsStripsLocalImportWhenUnnegotiated(t *testing.T) {
	supported := true
	snapshot := wire.LocalModelsSnapshot{
		Available:            true,
		ObservedAt:           "2026-12-28T10:00:00Z",
		LocalImportSupported: &supported,
		Pools:                []wire.LocalModelPool{},
		Models: []wire.LocalModel{
			{
				ID:           "local-llama:Q4_K_M",
				Name:         "Llama",
				Quant:        "Q4_K_M",
				Fit:          "unified",
				State:        "idle",
				Availability: wire.LocalModelAvailability{Downloadable: true},
				LocalImport: &wire.LocalModelLocalImport{
					SourceTool:       "ollama",
					SourceLabel:      "Ollama",
					ReferenceMode:    "external_readonly",
					PrimaryPath:      "/models/llama.gguf",
					ShardCount:       1,
					StandbyOnRestart: true,
				},
			},
		},
	}

	stream := &downloadSourceStream{}
	d := &Daemon{computerID: "comp-1", protocolVersion: protocol.Version, localModelsStream: stream}

	// Without serviceFeatureLocalModelsImport: strip both snapshot flag and row metadata.
	d.localModelsImport.Store(false)
	d.PublishLocalModels(snapshot)
	stream.mu.Lock()
	rawLegacy := stream.events[0].Payload
	stream.mu.Unlock()
	var legacyFrame wire.RunnerLocalModels
	if err := json.Unmarshal(rawLegacy, &legacyFrame); err != nil {
		t.Fatal(err)
	}
	if legacyFrame.LocalModels.LocalImportSupported != nil || legacyFrame.LocalModels.Models[0].LocalImport != nil {
		t.Fatalf("expected legacy service to receive stripped snapshot, got %+v", legacyFrame.LocalModels)
	}

	// With serviceFeatureLocalModelsImport: preserve both fields.
	d.localModelsImport.Store(true)
	d.PublishLocalModels(snapshot)
	stream.mu.Lock()
	rawNegotiated := stream.events[1].Payload
	stream.mu.Unlock()
	var negotiatedFrame wire.RunnerLocalModels
	if err := json.Unmarshal(rawNegotiated, &negotiatedFrame); err != nil {
		t.Fatal(err)
	}
	if negotiatedFrame.LocalModels.LocalImportSupported == nil || !*negotiatedFrame.LocalModels.LocalImportSupported {
		t.Fatalf("expected negotiated service to receive local_import_supported=true, got %+v", negotiatedFrame.LocalModels.LocalImportSupported)
	}
	if negotiatedFrame.LocalModels.Models[0].LocalImport == nil || negotiatedFrame.LocalModels.Models[0].LocalImport.PrimaryPath != "/models/llama.gguf" {
		t.Fatalf("expected negotiated service to receive local_import metadata, got %+v", negotiatedFrame.LocalModels.Models[0].LocalImport)
	}
}

func TestHandleLocalModelsImportCommandOwnerAndStructuredError(t *testing.T) {
	lib := &fakeLocalImportLibrary{
		importResult: wire.LocalModelImportResult{ModelID: "local-qwen3:Q4_K_M", AlreadyExisted: false},
	}
	d := &Daemon{
		computerID:      "comp-1",
		protocolVersion: protocol.Version,
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		localModels:     lib,
	}
	makeCmd := func(owner string, action string) protocol.Command {
		payload, err := json.Marshal(wire.CapabilityLocalModelsImport{
			ProtocolVersion: protocol.Version,
			CommandID:       "cmd-import-1",
			RunnerID:        "comp-1",
			TenantID:        "tenant-1",
			OwnerActorID:    owner,
			ConnectionEpoch: 1,
			ExpiresAt:       time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano),
			Type:            wire.TypeExecute,
			Kind:            wire.KindLocalModelsImport,
			Action:          action,
			PrimaryPath:     "/models/qwen3.gguf",
		})
		if err != nil {
			t.Fatal(err)
		}
		return protocol.Command{
			Type:            protocol.CommandCapabilityLocalModelsImport,
			CommandID:       "cmd-import-1",
			RunnerID:        "comp-1",
			ConnectionEpoch: 1,
			Payload:         payload,
		}
	}

	// Non-owner rejected.
	stream := &downloadSourceStream{}
	if err := d.handleLocalModelsImportCommand(context.Background(), stream, makeCmd("stranger-2", "import")); err != nil {
		t.Fatal(err)
	}
	stream.mu.Lock()
	ev := stream.events[0]
	stream.mu.Unlock()
	if ev.Type != protocol.EventCapabilityLocalModelsImportFailed {
		t.Fatalf("expected failed event for non-owner, got %s", ev.Type)
	}

	// Owner succeeds.
	stream = &downloadSourceStream{}
	if err := d.handleLocalModelsImportCommand(context.Background(), stream, makeCmd("owner-1", "import")); err != nil {
		t.Fatal(err)
	}
	stream.mu.Lock()
	ev = stream.events[0]
	stream.mu.Unlock()
	if ev.Type != protocol.EventCapabilityLocalModelsImportSucceeded {
		t.Fatalf("expected succeeded event for owner, got %s", ev.Type)
	}

	// Structured LocalImportError propagates exact code.
	lib.err = &localmodels.LocalImportError{Code: "DATALESS_CLOUD_FILE", Message: "File is in iCloud", Retryable: false}
	stream = &downloadSourceStream{}
	if err := d.handleLocalModelsImportCommand(context.Background(), stream, makeCmd("owner-1", "import")); err != nil {
		t.Fatal(err)
	}
	stream.mu.Lock()
	var failed wire.CapabilityLocalModelsImportFailed
	if err := json.Unmarshal(stream.events[0].Payload, &failed); err != nil {
		t.Fatal(err)
	}
	stream.mu.Unlock()
	if failed.Error.Code != "DATALESS_CLOUD_FILE" {
		t.Fatalf("expected DATALESS_CLOUD_FILE, got %s", failed.Error.Code)
	}
}

func TestMarshalLocalImportDiscoverReplyTrimsToFrameAndNodeLimits(t *testing.T) {
	makeReply := func(count int, pathPad int) wire.CapabilityLocalModelsImportSucceeded {
		cands := make([]wire.LocalModelDiscoverCandidate, 0, count)
		pad := strings.Repeat("a", pathPad)
		for i := 0; i < count; i++ {
			p := fmt.Sprintf("/models/%s/model-%03d.gguf", pad, i)
			cands = append(cands, wire.LocalModelDiscoverCandidate{
				CandidateID:          fmt.Sprintf("loc_%012d", i),
				SourceKind:           "custom_root",
				SourceLabel:          "Custom folder",
				DisplayName:          fmt.Sprintf("Model %03d", i),
				SuggestedModelID:     fmt.Sprintf("local-model-%03d:Q4_K_M", i),
				PrimaryPath:          p,
				CanonicalPath:        p,
				AlternatePaths:       []string{},
				Files:                []wire.LocalModelDiscoverFile{{Path: p, SizeBytes: 1024, Role: "weights"}},
				ShardCount:           1,
				MissingShards:        []string{},
				MmprojCandidates:     []wire.LocalModelDiscoverMmprojCandidate{},
				WeightsBytes:         1024,
				Quant:                "Q4_K_M",
				EstimatedMemoryBytes: 2048,
				MemoryEstimateBasis:  "rough_1.2x_plus_0.8gb",
				MemoryStatus:         "comfortable",
				Importable:           true,
			})
		}
		return wire.CapabilityLocalModelsImportSucceeded{
			ProtocolVersion: protocol.Version,
			CommandID:       "cmd-discover-1",
			RunnerID:        "comp-1",
			TenantID:        "tenant-1",
			OwnerActorID:    "owner-1",
			ConnectionEpoch: 1,
			ExpiresAt:       time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano),
			Type:            wire.TypeExecuted,
			Kind:            wire.KindLocalModelsImport,
			Outcome:         wire.OutcomeSucceeded,
			Action:          "discover",
			Discover: &wire.LocalModelImportDiscoverResult{
				Mode:       "auto",
				ScannedAt:  "2026-12-29T00:00:00Z",
				Host:       wire.LocalModelDiscoverHost{Platform: "linux", Arch: "x86_64"},
				Sources:    []wire.LocalModelDiscoverSource{},
				Candidates: cands,
				Warnings:   []wire.LocalModelDiscoverWarning{},
			},
		}
	}

	// Byte-limit trimming keeps prefix and marks Truncated=true with frame_limit.
	byteReply := makeReply(20, 400)
	payload, err := marshalLocalImportReplyWithLimits(&byteReply, 8000, 60000)
	if err != nil {
		t.Fatalf("expected trimmed byte reply, got error: %v", err)
	}
	if len(payload) > 8000 {
		t.Fatalf("trimmed payload length %d exceeds 8000", len(payload))
	}
	if !byteReply.Discover.Truncated || byteReply.Discover.TruncationReason != "frame_limit" {
		t.Fatalf("expected truncated=true reason=frame_limit, got truncated=%v reason=%q", byteReply.Discover.Truncated, byteReply.Discover.TruncationReason)
	}
	if len(byteReply.Discover.Candidates) == 0 || len(byteReply.Discover.Candidates) >= 20 {
		t.Fatalf("expected partial trimmed candidates (1..19), got %d", len(byteReply.Discover.Candidates))
	}

	// JSON node-limit trimming keeps prefix within node budget.
	nodeReply := makeReply(25, 16)
	nodePayload, err := marshalLocalImportReplyWithLimits(&nodeReply, 1<<20, 200)
	if err != nil {
		t.Fatalf("expected trimmed node reply, got error: %v", err)
	}
	nodes, ok := countJSONNodes(nodePayload, 200)
	if !ok || nodes > 200 {
		t.Fatalf("trimmed node count %d (ok=%v) exceeds 200", nodes, ok)
	}
	if !nodeReply.Discover.Truncated || len(nodeReply.Discover.Candidates) == 0 || len(nodeReply.Discover.Candidates) >= 25 {
		t.Fatalf("expected partial node-trimmed candidates, got len=%d truncated=%v", len(nodeReply.Discover.Candidates), nodeReply.Discover.Truncated)
	}

	// End-to-end handleLocalModelsImportCommand never exceeds MaxFrameBytes.
	oversized := makeReply(60, 1024)
	oversized.Discover.Warnings = make([]wire.LocalModelDiscoverWarning, 128)
	for i := range oversized.Discover.Warnings {
		oversized.Discover.Warnings[i] = wire.LocalModelDiscoverWarning{
			Code:   "PERMISSION_DENIED",
			Path:   "/" + strings.Repeat("d/", 2000),
			Detail: strings.Repeat("x", 900),
		}
	}
	lib := &fakeLocalImportLibrary{discoverResult: *oversized.Discover}
	d := &Daemon{
		computerID:      "comp-1",
		protocolVersion: protocol.Version,
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		localModels:     lib,
	}
	cmdPayload, err := json.Marshal(wire.CapabilityLocalModelsImport{
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-disc-big",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: 1,
		ExpiresAt:       time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalModelsImport,
		Action:          "discover",
		Mode:            "auto",
	})
	if err != nil {
		t.Fatal(err)
	}
	stream := &downloadSourceStream{}
	if err := d.handleLocalModelsImportCommand(context.Background(), stream, protocol.Command{
		Type:            protocol.CommandCapabilityLocalModelsImport,
		CommandID:       "cmd-disc-big",
		RunnerID:        "comp-1",
		ConnectionEpoch: 1,
		Payload:         cmdPayload,
	}); err != nil {
		t.Fatal(err)
	}
	stream.mu.Lock()
	gotPayload := stream.events[0].Payload
	stream.mu.Unlock()
	if len(gotPayload) > maxLocalImportDiscoverReplyBytes {
		t.Fatalf("sent discover frame %d exceeds limit %d", len(gotPayload), maxLocalImportDiscoverReplyBytes)
	}
}
