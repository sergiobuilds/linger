package integration_test

import (
	"crypto/rand"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

// TestInteractiveModelSwitch holds a disposable TeamHub fixture open for the QA clients.
func TestInteractiveModelSwitch(t *testing.T) {
	dir := os.Getenv("QA_SESSION")
	settings := config.ForTest()
	settings.TeamHubInternalToken = teamHubInternalToken
	settings.NodeServicesInternalToken = nodeServicesInternalToken
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	settings.Mobile = config.MobileConfig{StaticKeySecret: key, LANAddress: os.Getenv("QA_PAIR_ADDRESS")}
	settings.PublicWebURL = "http://127.0.0.1:" + os.Getenv("QA_WEB_PORT")
	settings.CORSAllowedOrigins = []string{settings.PublicWebURL}
	env := newPersistentSessionEnvWithConfig(t, settings, withAgentManagement(&recordingAgentManagement{}), withLocalComputers(&recordingLocalComputers{}))
	me, computer := connectAnotherMeComputerWithDiagnostics(t, env, acmeTenant, "actor_acme_alice", byokPiDiagnostics())
	analyst := findSponsorAgentIDByName(t, env, "Research Analyst")
	reviewer := findSponsorAgentIDByName(t, env, "Code Reviewer")
	original := readAgentRuntimeRow(t, env, reviewer)
	const room = "room_model_switch"
	insertRuntimeRoomMembershipForAgent(t, env.pool, room, analyst)
	rt, err := agentruntimestate.New(env.pool).EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: readAgentRuntimeRow(t, env, analyst).AgentManagementID, RoomID: room}, TargetResidency: "active"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO agent_local_runs(run_id,context_key,status,started_at) VALUES ('qa-running',$1,'running',now())`, rt.Context.ContextKey); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "origin"), []byte(env.server.URL), 0600); err != nil {
		t.Fatal(err)
	}
	fmt.Printf("Open %s/t/%s/settings/models?computer=%s\n", settings.PublicWebURL, acmeTenant, computer)
	fmt.Printf("Another Me %s, Research Analyst %s, Code Reviewer %s\n", me, analyst, reviewer)
	idle := false
	for {
		if got := readAgentRuntimeRow(t, env, reviewer); got != original {
			t.Fatal("Unselected reviewer changed")
		}
		if _, err := os.Stat(filepath.Join(dir, "idle")); err == nil && !idle {
			if countRows(t, env, `SELECT count(*) FROM agent_local_runs WHERE run_id='qa-running' AND status='running'`) != 1 || readAgentRuntimeRow(t, env, analyst).ConfigurationRevision != 1 {
				t.Fatal("Busy agent interrupted or changed")
			}
			if _, err := env.pool.Exec(t.Context(), `DELETE FROM agent_local_runs WHERE run_id='qa-running'`); err != nil {
				t.Fatal(err)
			}
			fmt.Println("Analyst is idle. Retry the failed item.")
			idle = true
		}
		if _, err := os.Stat(filepath.Join(dir, "done")); err == nil {
			for _, id := range []string{me, analyst} {
				row := readAgentRuntimeRow(t, env, id)
				if row.Model != "localmodels-byok-v2" || row.Effort != "high" || row.ConfigurationRevision != 2 || row.RuntimeRevision != 2 || row.FollowsAnotherMeRuntime {
					t.Fatalf("Unexpected final row %+v", row)
				}
			}
			fmt.Println("Both selected agents changed exactly once. Reviewer unchanged.")
			return
		}
		if _, err := os.Stat(filepath.Join(dir, "stop")); err == nil {
			t.Skip("QA stopped before final assertions")
		}
		time.Sleep(time.Second)
	}
}
