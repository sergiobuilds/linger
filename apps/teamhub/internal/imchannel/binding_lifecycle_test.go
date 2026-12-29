package imchannel

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type unavailableCatalogNode struct{ *fakeNode }

func (*unavailableCatalogNode) Plugins(context.Context) ([]Plugin, error) {
	return nil, errors.New("catalog unavailable")
}

func TestInboundScopeSurvivesResumeAndChangesOnNewPairing(t *testing.T) {
	fs := newFakeStore()
	fc := &fakeCollab{}
	svc := New(fs, fc, &fakeDecisions{}, testSecretBox(t), &unavailableCatalogNode{&fakeNode{}}, nil)
	for i, session := range []string{"seal1", "seal1", "seal2"} {
		bindingID := fmt.Sprintf("binding%d", i)
		fs.bindings[bindingID] = store.ImChannelBinding{ID: bindingID, SealedCredentials: []byte(session), TenantID: "ten_1", AccountID: "acc_1", HumanActorID: "act_1", Provider: "plugin.demo.chat", Enabled: true, ConfigJson: []byte(`{"remote_user_id":"a"}`)}
		_, err := svc.IngestInbound(t.Context(), bindingID, InboundInput{ExternalID: "123", SenderExternalID: "a", Text: "hello", AdapterStatePatch: map[string]any{"cursor": "123"}})
		if err != nil {
			t.Fatal(err)
		}
		delete(fs.bindings, bindingID)
	}
	if len(fc.keys) != 3 || fc.keys[0] != fc.keys[1] || fc.keys[0] == fc.keys[2] {
		t.Fatalf("unexpected pairing scopes: %v", fc.keys)
	}
}

func TestResumeWithoutLivePluginCatalog(t *testing.T) {
	fs := newFakeStore()
	fc := &fakeCollab{latest: 7}
	fn := &fakeNode{}
	svc := New(fs, fc, &fakeDecisions{}, testSecretBox(t), &unavailableCatalogNode{fn}, nil)
	fs.bindings["binding3"] = store.ImChannelBinding{
		ID:            "binding3",
		TenantID:      "ten_1",
		AccountID:     "acc_1",
		HumanActorID:  "act_1",
		Provider:      "wechat",
		Enabled:       false,
		RuntimeStatus: "disconnected",
	}

	binding, err := svc.SetEnabled(t.Context(), "ten_1", "acc_1", "act_1", "wechat", true)
	if err != nil {
		t.Fatal(err)
	}
	if !binding.Enabled || binding.ID == "" || binding.ID == "binding3" || binding.RuntimeStatus != "starting" {
		t.Fatalf("returned binding = %+v, want enabled rotated binding in starting state", binding)
	}
	if _, oldExists := fs.bindings["binding3"]; oldExists {
		t.Fatalf("old paused binding ID was not rotated in store: %+v", fs.bindings)
	}
	persisted, ok := fs.bindings[binding.ID]
	if !ok {
		t.Fatalf("resumed binding %q missing from store: %+v", binding.ID, fs.bindings)
	}
	if !persisted.Enabled || persisted.RuntimeStatus != "starting" {
		t.Fatalf("persisted binding = %+v, want enabled starting binding", persisted)
	}
	if !persisted.OutboundRoomID.Valid || persisted.OutboundRoomID.String != "room_channel_wechat" || persisted.OutboundRoomSeq != 7 {
		t.Fatalf("persisted outbound watermark = (%q, %d), want (room_channel_wechat, 7)", persisted.OutboundRoomID.String, persisted.OutboundRoomSeq)
	}
	if fc.openCalls != 1 {
		t.Fatalf("room opens = %d, want 1", fc.openCalls)
	}
	deadline := time.Now().Add(time.Second)
	for {
		fn.mu.Lock()
		reconciles := fn.reconciles
		fn.mu.Unlock()
		if reconciles == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("reconciles = %d, want 1", reconciles)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestResumeRequiresRetainedComputerBeforeOpeningRoom(t *testing.T) {
	fs, fc := newFakeStore(), &fakeCollab{}
	svc := New(fs, fc, &fakeDecisions{}, testSecretBox(t), &fakeNode{}, nil)
	const provider = "plugin.demo.chat"
	fs.bindings["binding"] = store.ImChannelBinding{ID: "binding", TenantID: "ten", HumanActorID: "actor", Provider: provider, ConfigJson: []byte(`{"computer_id":"comp"}`)}
	fs.computer = store.RuntimeLocalComputer{ComputerID: "comp", OwnerTenantID: "ten", OwnerActorID: "actor"}
	fs.computer.RemovedAt.Valid = true
	if _, err := svc.SetEnabled(t.Context(), "ten", "account", "actor", provider, true); !errors.Is(err, ErrConflict) || fc.openCalls != 0 {
		t.Fatalf("removed computer: %v, room opens: %d", err, fc.openCalls)
	}
	fs.computer.RemovedAt.Valid = false
	if b, err := svc.SetEnabled(t.Context(), "ten", "account", "actor", provider, true); err != nil || !b.Enabled || fc.openCalls != 1 {
		t.Fatalf("retained computer: %v, room opens: %d", err, fc.openCalls)
	}
}
