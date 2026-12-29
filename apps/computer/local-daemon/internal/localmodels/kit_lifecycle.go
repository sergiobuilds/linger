package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"time"
)

const kitLifecycleSchema = "localmodels.model-lifecycle/v1"

// Select once from the installed package. A broken lifecycle operation must
// never start a second, legacy teardown against a partially stopped Kit.
func (t *Tool) ownsLifecycle() bool { return t.hasModule("model_lifecycle.py") }

type lifecycleRequest struct {
	Schema          string   `json:"schema,omitempty"`
	Action          string   `json:"action"`
	BaseDir         string   `json:"base_dir,omitempty"`
	Selector        string   `json:"selector,omitempty"`
	Fallback        string   `json:"fallback,omitempty"`
	Busy            []string `json:"busy,omitempty"`
	FoundationsRoot string   `json:"foundations_root,omitempty"`
	KeepController  bool     `json:"keep_controller,omitempty"`
}

// The supervisor and the offline Desktop quit path use the same private
// entry point. Independent HTTP clients have no lifecycle authority.
func (t *Tool) runLifecycle(ctx context.Context, client *KitClient, env map[string]string, tempDir string, req lifecycleRequest, result any) error {
	started := time.Now()
	var out []byte
	var code int
	var err error
	if t.hasManagement() {
		if client == nil {
			var closeSession func()
			client, closeSession, err = t.managementSession(ctx, env)
			if err != nil {
				return err
			}
			defer closeSession()
		}
		if req.FoundationsRoot == FoundationsRoot(t.StateDirectory) {
			req.FoundationsRoot = ""
		}
		out, code, err = client.runManagement(ctx, lifecycleActions, req)
	} else {
		out, code, err = t.legacyLifecycle(ctx, env, tempDir, req)
	}
	slog.Info("local_models.kit_lifecycle", "action", req.Action, "duration_ms", time.Since(started).Milliseconds(), "exit_code", code, "canceled", ctx.Err() != nil)
	if err != nil {
		return err
	}
	if code != 0 {
		return fmt.Errorf("Kit %s exited %d", req.Action, code)
	}
	var reply struct {
		Schema string
		Result json.RawMessage
	}
	if json.Unmarshal(out, &reply) != nil || reply.Schema != kitLifecycleSchema || len(reply.Result) == 0 || reply.Result[0] != '{' {
		return errors.New("invalid Kit lifecycle response")
	}
	return json.Unmarshal(reply.Result, result)
}

func (t *Tool) legacyLifecycle(ctx context.Context, env map[string]string, tempDir string, req lifecycleRequest) ([]byte, int, error) {
	req.Schema, req.BaseDir = kitLifecycleSchema, t.BaseDirectory
	input, err := json.Marshal(req)
	if err != nil {
		return nil, -1, err
	}
	args := []string{"-P", "-s", "-S", "-m", "localmodels.model_lifecycle"}
	out, _, code, err := t.runBuffered(ctx, env, tempDir, "kit-lifecycle", maxEventLine, args, input)
	return out, code, err
}

func (l *Library) restoreManaged(ctx context.Context, tool *Tool, gen uint64, opts RestoreOptions, source *OverlayState, planID string) (RestoreResult, error) {
	req := lifecycleRequest{Action: "restore"}
	selected := source.UsesLocalKit() || (source == nil && planID != "")
	l.mu.Lock()
	for id := range l.unloading {
		req.Busy = append(req.Busy, id)
	}
	for id := range l.jobs {
		req.Busy = append(req.Busy, id)
	}
	l.mu.Unlock()
	if selected {
		req.Fallback = planID
		if source != nil {
			req.Selector = NormalizeLocalPiModel(source.RuntimeModel)
		}
	}
	var client *KitClient
	// Kit may have pending resume entries even without a selected model.
	// Reconcile an interrupted commit before either form of restore.
	if jobs := l.weights.commits(); selected || len(jobs) > 0 {
		defer l.holdKit()()
		var err error
		client, err = l.modelClient(ctx, tool, gen)
		if err != nil {
			return RestoreResult{}, err
		}
		// A missing receipt must not block a different selected model. Kit
		// also considers pending resume entries, so explicitly exclude the
		// unresolved ID from that pass.
		var pending string
		for id := range jobs {
			if !selected || req.selectsOtherModel(tool.StateDirectory, id) {
				req.Busy = append(req.Busy, id)
			} else {
				pending = id
			}
		}
		if len(jobs) == 0 || pending != "" {
			intent := &weightRestoreIntent{request: req, gen: gen, model: pending}
			l.mu.Lock()
			l.weightRestore = intent
			l.mu.Unlock()
			err = l.beforeWeightRestore(ctx, client, gen)
			model, grant := l.weights.commit()
			if pending != "" {
				model, grant = pending, l.weights.commits()[pending]
				if grant.CommitID == "" && ctx.Err() == nil {
					err = nil
				}
			}
			l.mu.Lock()
			if l.weightRestore == intent {
				if err != nil && ctx.Err() == nil && selected && grant.CommitID != "" {
					intent.model, intent.jobID = model, grant.CommitID
				} else {
					l.weightRestore = nil
				}
			}
			l.mu.Unlock()
		}
		// Failed rows do not trigger job polling. Re-read status while Kit
		// takes over pending loads from a previous owner.
		if ctx.Err() == nil {
			l.scheduleBackgroundRefresh()
		}
		if err != nil {
			return RestoreResult{}, err
		}
	}
	var result RestoreResult
	if err := tool.runLifecycle(ctx, client, l.environment, l.jobDirectory, req, &result); err != nil {
		if ctx.Err() == nil {
			l.scheduleBackgroundRefresh()
		}
		return result, err
	}
	active := append(append([]string(nil), result.AlreadyHealthy...), result.Restored...)
	return l.finishRestore(ctx, opts, tool.StateDirectory, planID, active, result)
}

// Keep only the startup request that was blocked by this exact receipt.
// A new startup reads the persisted job ID and the current selection afresh.
type weightRestoreIntent struct {
	request lifecycleRequest
	model   string
	jobID   string
	gen     uint64
}

func (r lifecycleRequest) selectsOtherModel(dir, pending string) bool {
	if r.Selector == "" {
		return r.Fallback != "" && r.Fallback != pending
	}
	_, selected, found := findDiskModelByPiModel(dir, r.Selector)
	return found && selected.ID != pending
}

// Kit preserves a queued model while its switch owns admission. A newer
// owner choice withdraws just that warmup from Linger's shared resume list.
// The caller holds the offline lifecycle lock. Keep an explicit empty list
// so that startup cannot fall back to the model that was just stopped.
func withdrawWeightResume(dir, id string) {
	ids, ok := ReadResumeLocalModels(dir)
	if !ok || !slices.Contains(ids, id) {
		return
	}
	if err := WriteResumeLocalModels(dir, slices.DeleteFunc(ids, func(model string) bool { return model == id })); err != nil {
		slog.Warn("local_models.resume_withdraw_failed", "model", id, "error", err)
	}
}

func (l *Library) cancelWeightRestore(ctx context.Context, id string, deadline time.Time) {
	l.mu.Lock()
	intent := l.weightRestore
	if intent == nil || intent.model != "" && intent.model != id {
		l.mu.Unlock()
		return
	}
	request, unresolved := intent.request, intent.model == ""
	l.mu.Unlock()
	tool, gen := l.toolHandle.Snapshot()
	if tool == nil || gen != intent.gen || unresolved && request.selectsOtherModel(tool.StateDirectory, id) {
		return
	}
	l.mu.Lock()
	if l.weightRestore != intent || intent.model != "" && intent.model != id {
		l.mu.Unlock()
		return
	}
	l.weightRestore = nil
	l.mu.Unlock()
	ctx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	unlock, err := AcquireOfflineLifecycleLock(ctx, tool.StateDirectory)
	if err != nil {
		return
	}
	defer unlock()
	withdrawWeightResume(tool.StateDirectory, id)
}

// A late receipt can complete the original warmup once. Never re-enter the
// startup scheduler or replay other resume entries from this callback.
func (l *Library) resumeWeightRestore(ctx context.Context, client *KitClient, gen uint64, id, jobID string) {
	l.mu.Lock()
	intent := l.weightRestore
	if intent == nil || intent.jobID != jobID || intent.gen != gen {
		l.mu.Unlock()
		return
	}
	busy := l.weightBusyLocked(false)
	l.mu.Unlock()
	defer func() {
		l.mu.Lock()
		if l.weightRestore == intent {
			l.weightRestore = nil
		}
		l.mu.Unlock()
	}()
	if busy {
		return
	}
	tool := l.currentTool()
	if tool == nil || !l.lifecycleMu.TryLock() {
		return
	}
	defer l.lifecycleMu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, l.ensureLoadTimeout)
	defer cancel()
	unlock, err := AcquireOfflineLifecycleLock(ctx, tool.StateDirectory)
	if err != nil {
		return
	}
	defer unlock()
	check, cancelCheck := context.WithTimeout(ctx, l.statusTimeout)
	defer cancelCheck()
	data, _, err := client.librarySnapshot(check)
	if err != nil {
		return
	}
	snapshot, err := mapStatus(data, l.now())
	if err != nil || !snapshot.Available {
		return
	}
	req := intent.request
	eligible := false
	for _, row := range snapshot.Models {
		if row.ID != id {
			req.Busy = append(req.Busy, row.ID)
			continue
		}
		eligible = row.State == "idle" && row.WeightUpdate == nil &&
			(sameLocalPiModel(row.PiModel, req.Selector) || req.Selector == "" && req.Fallback == id)
	}
	if !eligible || l.weightBusy(ctx, gen) {
		return
	}
	source := ReadOverlay(tool.StateDirectory)
	if req.Selector != "" {
		if !source.UsesLocalKit() || !sameLocalPiModel(source.RuntimeModel, req.Selector) {
			withdrawWeightResume(tool.StateDirectory, id)
			return
		}
	} else if source != nil || readSavedPlanModelID(tool.StateDirectory) != id {
		withdrawWeightResume(tool.StateDirectory, id)
		return
	}
	l.mu.Lock()
	ready := l.weightRestore == intent && !l.weightBusyLocked(false) && ctx.Err() == nil
	if ready {
		l.weightRestore = nil
	}
	l.mu.Unlock()
	if !ready {
		return
	}
	var result RestoreResult
	if err := tool.runLifecycle(ctx, client, l.environment, l.jobDirectory, req, &result); err == nil && len(result.Restored) > 0 {
		l.runtimeChanged()
		l.catalogChanged()
	}
}
