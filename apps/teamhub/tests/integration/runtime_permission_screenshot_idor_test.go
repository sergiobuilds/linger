package integration_test

import (
	"bytes"
	"encoding/base64"
	"net/http"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/permissionreview"
)

func TestRuntimePermissionScreenshotIDOR(t *testing.T) {
	allowParallelIntegrationTest(t)

	judge := &fakePermissionJudge{decision: permissionreview.DecisionNeedsApproval}
	env, alice := newAgentRunEnv(t, "http://127.0.0.1:1", withPermissionJudge(judge))
	const roomID = "runtime-permission-screenshot-idor-room"
	insertRuntimeRoomMembership(t, env.pool, roomID)
	if code, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", humanTextMessage("approve the browser merge action"), "permission-screenshot-idor-ask"); code != http.StatusCreated {
		t.Fatalf("sponsor message=%d %s", code, body)
	}

	service := agentruntimestate.New(env.pool)
	ensured, err := service.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref:             agentruntimestate.ContextRef{Kind: "meta", AgentID: testRuntimeAgentID, RoomID: roomID},
		TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	const fence = "permission-screenshot-idor-instance"
	startRuntimeEpoch(t, service, fence)
	key := ensured.Context.ContextKey
	submitted, err := service.SubmitTrustedTurn(t.Context(), agentruntimestate.SubmitTrustedTurnInput{
		ContextKey: key,
		Epoch:      fence,
		Inputs:     []agentruntimestate.RuntimeInput{runtimeInput("permission-screenshot-idor-input", "trusted_turn", "", "Click Merge")},
	})
	if err != nil {
		t.Fatal(err)
	}
	if runClaim, err := service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID:    "claim-permission-screenshot-idor",
		ContextKey: key,
		Epoch:      fence,
	}); err != nil || runClaim.Run == nil {
		t.Fatalf("claim Run=%+v error=%v", runClaim, err)
	}

	pngMagic := []byte("\x89PNG\r\n\x1a\n")
	png := []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\rIDATx\x9cc\xf8\xcf\xc0\xf0\x1f\x00\x05\x00\x01\xff\x89\x99=\x1d\x00\x00\x00\x00IEND\xaeB`\x82")
	status, body := agentRuntimeStateRequest(t, env.server.Config.Handler, http.MethodPost, "/v0/agent-runtime/permission-reviews", teamHubInternalToken, map[string]any{
		"context_key":       key,
		"execution_run_ref": submitted.RunID,
		"operation_id":      "permission-screenshot-idor-operation",
		"request_id":        "review-gui-screenshot-idor",
		"action":            map[string]any{"runtime": "claude", "surface": "browser", "tool": "mcp__browser__browser_click", "input": `{"element":"Merge","target":"e42"}`},
		"evidence": map[string]any{
			"browser":    map[string]any{"url": "http://gitlab.example.com/group/repo/-/merge_requests/2141", "title": "feat: queue (!2141) · GitLab", "target_role": "button", "target_name": "Merge"},
			"screenshot": map[string]any{"media_type": "image/png", "data": base64.StdEncoding.EncodeToString(png), "width": 1, "height": 1},
		},
	})
	var gui struct {
		Decision      string `json:"decision"`
		InteractionID string `json:"interaction_id"`
	}
	decode(t, body, &gui)
	if status != http.StatusOK || gui.Decision != "needs_approval" || gui.InteractionID == "" {
		t.Fatalf("gui review=%d %s", status, body)
	}

	var messageID string
	if err := env.pool.QueryRow(t.Context(), `SELECT message_id FROM decisions WHERE id=$1`, gui.InteractionID).Scan(&messageID); err != nil {
		t.Fatal(err)
	}
	code, _, cardBody := env.request(alice, http.MethodGet, "/v0/rooms/"+roomID+"/messages/"+messageID, nil, "")
	if code != http.StatusOK {
		t.Fatalf("card message=%d %s", code, cardBody)
	}
	var message struct {
		Card struct {
			RuntimePermission *struct {
				Screenshot *struct {
					URL string `json:"url"`
				} `json:"screenshot"`
			} `json:"runtime_permission"`
		} `json:"card"`
	}
	decode(t, cardBody, &message)
	if message.Card.RuntimePermission == nil || message.Card.RuntimePermission.Screenshot == nil {
		t.Fatalf("permission card missing screenshot metadata: %s", cardBody)
	}
	screenshotURL := message.Card.RuntimePermission.Screenshot.URL
	if want := "/v0/decisions/" + gui.InteractionID + "/screenshot"; screenshotURL != want {
		t.Fatalf("screenshot URL=%q want=%q", screenshotURL, want)
	}

	// Positive control: the decision owner in tenant A reads the PNG bytes.
	code, header, image := env.request(alice, http.MethodGet, screenshotURL, nil, "")
	if code != http.StatusOK || header.Get("Content-Type") != "image/png" || header.Get("X-Content-Type-Options") != "nosniff" || !bytes.HasPrefix(image, pngMagic) || !bytes.Equal(image, png) {
		t.Fatalf("owner screenshot=%d type=%s nosniff=%q bytes=%d", code, header.Get("Content-Type"), header.Get("X-Content-Type-Options"), len(image))
	}

	// Same-tenant non-approver IDOR check: another authenticated account in
	// tenant A, even after joining the Room, cannot read alice's screenshot.
	bob := seedPeerHuman(t, env)
	if memberStatus, memberBody := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); memberStatus != http.StatusOK {
		t.Fatalf("add peer member=%d %s", memberStatus, memberBody)
	}
	code, _, bobBody := env.request(bob, http.MethodGet, screenshotURL, nil, "")
	if code != http.StatusNotFound {
		t.Fatalf("same-tenant non-approver screenshot=%d want=404 body=%q", code, bobBody)
	}
	if bytes.Contains(bobBody, pngMagic) {
		t.Fatalf("same-tenant non-approver response leaked PNG magic bytes")
	}

	// Cross-tenant IDOR check: an authenticated account in tenant B cannot read
	// tenant A's decision screenshot.
	const otherPassword = "teamhub-dev-screenshot-idor-other"
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO accounts(id,email,password_hash)
		VALUES('account_screenshot_idor_other','screenshot-idor-other@example.com',$1)`,
		lowCostIntegrationPasswordHash("screenshot-idor-other@example.com", otherPassword)); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO actors(id,tenant_id,kind,display_name,account_id)
		VALUES('actor_screenshot_idor_other','tenant_screenshot_idor_other','human','Other Tenant Human','account_screenshot_idor_other')`); err != nil {
		t.Fatal(err)
	}
	otherTenant := env.login("screenshot-idor-other", otherPassword)
	code, _, otherBody := env.request(otherTenant, http.MethodGet, screenshotURL, nil, "")
	if code != http.StatusNotFound {
		t.Fatalf("cross-tenant screenshot=%d want=404 body=%q", code, otherBody)
	}
	if bytes.Contains(otherBody, pngMagic) {
		t.Fatalf("cross-tenant response leaked PNG magic bytes")
	}
}
