package localmodels

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// A status transition may arrive before the unload has released its own
// preemption fence or ensure turn. Check again after releasing both.
func (l *Library) resumeIdleWeightUpdate(id string) {
	if l.weights == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	row := l.rowLocked(func(m wire.LocalModel) bool { return m.ID == id })
	if row != nil && row.State == "idle" && row.WeightUpdate != nil && row.WeightUpdate.State == "staged" {
		l.weights.signal()
	}
}

// Only an explicit Start waits for an already submitted offline transaction.
// Its foreground fence prevents another commit from starting in between.
// Inference and voice never join this wait.
func (l *Library) waitWeightCommit(ctx context.Context, id string, deadline time.Time) bool {
	l.mu.Lock()
	done := l.weightCommit
	same := l.weightModel == id
	l.mu.Unlock()
	if done == nil || !same {
		return true
	}
	wait, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	select {
	case <-done:
		return wait.Err() == nil
	case <-wait.Done():
	case <-l.ctx.Done():
	}
	return false
}

// StartWeightUpdates resumes owner-approved work off the startup and Run paths.
// Only the resident Daemon starts this loop. No grants means no Kit polling.
func (l *Library) StartWeightUpdates(ctx context.Context) {
	w := l.weights
	if w == nil || !l.track(1) {
		return
	}
	go func() {
		defer l.wg.Done()
		ctx, cancel := context.WithCancel(ctx)
		defer cancel()
		stop := context.AfterFunc(l.ctx, cancel)
		defer stop()
		w.load()
		// A platform probe for an unrelated offer must not hold up a
		// short idle window. Keep hint sampling off the job loop.
		l.wg.Go(func() {
			for {
				select {
				case <-ctx.Done():
					return
				case <-w.observe:
					l.sampleNetworkCost(ctx)
				}
			}
		})
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			case <-w.wake:
			}
			if !w.pending(l.now(), false) || l.ActiveJobCount() > 0 || l.ActiveInferenceLeaseCount() > 0 || !l.hasWeightWork() {
				continue
			}
			tool, gen := l.toolHandle.Snapshot()
			if !tool.hasManagement() || ReadOverlay(tool.StateDirectory).usesIndependentKit() {
				continue
			}
			func() {
				defer l.holdKit()()
				check, cancelCheck := context.WithTimeout(ctx, l.statusTimeout)
				defer cancelCheck()
				client, err := l.modelClient(check, tool, gen)
				if err == nil {
					l.tryWeightUpdate(ctx, client, gen, false)
				}
			}()
		}
	}()
}

// A cached row can suppress polling a stopped or older Kit, but never
// authorizes a mutation. The scheduler always reads a fresh status first.
func (l *Library) hasWeightWork() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.current == nil || !l.current.Available {
		return false
	}
	for _, m := range l.current.Models {
		u := m.WeightUpdate
		if u != nil && !(m.State == "loaded" && u.State == "staged") {
			return true
		}
	}
	return false
}

func (w *weightUpdates) pending(now time.Time, restore bool) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, g := range w.grants {
		if restore && (!g.Approved || !g.Staged && !g.Staging && g.Limit > 0) {
			continue
		}
		if (g.Approved || g.Staging) && !now.Before(g.RetryAt) {
			return true
		}
	}
	return false
}

func (l *Library) weightBusy(ctx context.Context, gen uint64) bool {
	if ctx.Err() != nil || l.toolHandle.Generation() != gen {
		return true
	}
	if u := l.toolHandle.updater; u != nil {
		u.mu.Lock()
		busy := u.closed || u.opDone != nil
		u.mu.Unlock()
		if busy || u.speech.ActiveJobCount() != 0 || u.tts.ActiveJobCount() != 0 || u.activeInferenceCount() != 0 {
			return true
		}
	}
	path := installerLockPath(l.currentTool())
	return path != "" && l.installerLockBusy(ctx, path)
}

// The caller holds exactly one Kit reference. Check activity again under
// the lease lock immediately before reserving a stage or an idle commit.
func (l *Library) weightBusyLocked(restore bool) bool {
	if l.closed || l.stoppingCount > 0 || !restore && len(l.restoreCancels) > 0 || l.activeKitCalls > 1 ||
		l.activePreLaunch > 0 || l.prefetchActive || l.prefetchUserPreempt > 0 || len(l.engineUpgrades) > 0 ||
		len(l.pendingEngineUpgrades) > 0 || len(l.jobs) > 0 || len(l.unloading) > 0 || len(l.probes) > 0 || len(l.prefixWarmups) > 0 {
		return true
	}
	for _, a := range l.activity {
		if a.activeLeases != 0 {
			return true
		}
	}
	for _, e := range l.ensures {
		if len(e.turn) > 0 {
			return true
		}
	}
	return l.current != nil && l.hasAdoptedJobLocked(*l.current)
}

// A fresh supervised status is the only source of eligibility, stage
// verification and residency. Startup never stages or probes the network.
func (l *Library) tryWeightUpdate(ctx context.Context, client *KitClient, gen uint64, restore bool) {
	w := l.weights
	if w == nil || client == nil || client.management == "" {
		return
	}
	w.load()
	if !w.pending(l.now(), restore) || l.weightBusy(ctx, gen) {
		return
	}
	ctx, preempt := context.WithCancel(ctx)
	defer preempt()
	l.mu.Lock()
	if l.weightBusyLocked(restore) || l.weightCancel != nil || l.weightModel != "" {
		l.mu.Unlock()
		return
	}
	l.weightCancel = preempt
	l.mu.Unlock()
	defer func() {
		l.mu.Lock()
		l.weightCancel = nil
		if l.weightCommit != nil {
			close(l.weightCommit)
			l.weightCommit = nil
		}
		l.weightModel, l.weightRevision = "", ""
		l.mu.Unlock()
	}()
	check, cancel := context.WithTimeout(ctx, l.statusTimeout)
	defer cancel()
	data, _, err := client.librarySnapshot(check)
	if err != nil {
		return
	}
	snapshot, err := mapStatus(data, l.now())
	if err != nil {
		return
	}
	// Commit verified rows before considering a new transfer for another
	// model. Network checks and downloads can outlast an idle window.
	ready := 0
	for i, model := range snapshot.Models {
		if model.State == "idle" && model.WeightUpdate != nil && model.WeightUpdate.State == "staged" {
			snapshot.Models[ready], snapshot.Models[i] = model, snapshot.Models[ready]
			ready++
		}
		if model.State == "loading" || model.State == "downloading" {
			return
		}
		if u := model.WeightUpdate; u != nil && u.State == "downloading" {
			// Reclaim only a preparation this Daemon had already started.
			// A restart loses the event stream and any metered exception.
			w.mu.Lock()
			g := w.grants[model.ID]
			w.mu.Unlock()
			if !restore && g.Staging && g.Revision == u.TargetRevision && ctx.Err() == nil {
				client.pauseWeights(model.ID, g.Revision)
				l.RefreshAsync()
			}
			return
		}
	}
	for _, model := range snapshot.Models {
		u := model.WeightUpdate
		w.mu.Lock()
		g, ok := w.grants[model.ID]
		if ok && (model.State == "absent" || u != nil && u.TargetRevision != g.Revision) {
			_ = w.saveLocked(model.ID, weightGrant{})
		} else if u != nil && g.Approved && g.Staged && !restore && u.RemainingDownloadBytes <= g.Limit && (u.State == "available" || u.State == "paused") {
			// Kit lost its verification receipt. Re-verify through the same
			// supervised stage, with backoff if the receipt keeps vanishing.
			g.Staged = false
			g.stageFailed(l.now())
			_ = w.saveLocked(model.ID, g)
		} else if u != nil && (g.Staging || g.Approved && u.RemainingDownloadBytes > g.Limit) {
			// A lost partial file must not increase the approved transfer.
			g.Staging = false
			if u.RemainingDownloadBytes > g.Limit {
				g.Approved = false
			}
			_ = w.saveLocked(model.ID, g)
		}
		w.mu.Unlock()
		if !g.Approved || u == nil || u.TargetRevision != g.Revision || l.now().Before(g.RetryAt) {
			continue
		}
		apply := u.State == "staged"
		if apply && model.State != "idle" || !apply && (restore || g.Staged || u.State != "available" && u.State != "paused") {
			continue
		}
		if !apply && !g.anyNetwork && l.sampleNetworkCost(ctx) != "unmetered" {
			w.mu.Lock()
			changed := w.grants[model.ID] == g && g.phase != "waiting_for_network"
			if changed {
				g.phase = "waiting_for_network"
				w.grants[model.ID] = g
			}
			w.mu.Unlock()
			if changed {
				l.RefreshAsync()
			}
			continue
		}
		if l.weightBusy(ctx, gen) {
			return
		}
		l.runWeightJob(ctx, client, gen, model.ID, g, apply, restore)
		return
	}
}

func (l *Library) runWeightJob(ctx context.Context, client *KitClient, gen uint64, id string, g weightGrant, apply, restore bool) {
	w := l.weights
	l.mu.Lock()
	if l.weightBusyLocked(restore) || l.weightModel != "" || l.toolHandle.Generation() != gen || ctx.Err() != nil {
		l.mu.Unlock()
		return
	}
	l.weightModel, l.weightRevision = id, g.Revision
	l.mu.Unlock()
	w.mu.Lock()
	if w.grants[id] != g {
		w.mu.Unlock()
		return
	}
	if apply {
		// Consume consent durably before committing. Only a structured busy
		// refusal can re-arm it after an otherwise ambiguous transaction.
		g.phase = "applying"
		g.Approved = false
		g.Failures = 3
	} else {
		g.phase = "downloading"
		g.Staging = true
	}
	if w.saveLocked(id, g) != nil {
		w.mu.Unlock()
		return
	}
	w.mu.Unlock()
	// Foreground work can arrive while private state is being persisted.
	// Check again right before submission. Kit locks the actual offline
	// swap against loads, so never hold an ensure turn across an HTTP call.
	busy := l.weightBusy(ctx, gen)
	l.mu.Lock()
	busy = busy || l.weightBusyLocked(restore) || ctx.Err() != nil
	if apply && !busy {
		l.weightCommit = make(chan struct{})
		l.weightCancel = nil
	}
	l.mu.Unlock()
	result := "preempted"
	if !busy {
		if !restore {
			l.RefreshAsync()
		}
		result = l.transferWeights(ctx, client, gen, id, g, apply)
	}
	w.mu.Lock()
	if w.grants[id] == g {
		g.phase = ""
		g.Staging = !apply && (result == "failed" || result == "preempted")
		switch {
		case result == "success" && apply:
			g = weightGrant{}
		case result == "success":
			g.Staged = true
			g.RetryAt = time.Time{}
			w.signal()
		case result == "busy" || result == "preempted":
			g.Approved = true
			if !apply && !g.anyNetwork && result == "preempted" && (w.cost == "metered" || w.cost == "unknown") {
				g.phase = "waiting_for_network"
			}
			if apply {
				g.Failures = 0
				g.Staged = true
			}
			if result == "busy" {
				g.RetryAt = l.now().Add(30 * time.Second)
			}
		case !apply:
			g.stageFailed(l.now())
		}
		if err := w.saveLocked(id, g); err != nil {
			// A storage error must not turn a failure into a hot retry loop.
			w.grants[id] = weightGrant{Revision: g.Revision, Failures: 3}
		}
	}
	w.mu.Unlock()
	slog.Info("local_models.weight_update_finished", "model", id, "apply", apply, "outcome", result)
	if !restore {
		l.RefreshAsync()
	}
}

func (g *weightGrant) stageFailed(now time.Time) {
	g.Failures++
	if g.Failures >= 3 {
		g.Approved = false
	} else {
		g.RetryAt = now.Add(time.Minute << (g.Failures - 1))
	}
}

func (c *KitClient) pauseWeights(id, revision string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _, _ = c.runManagement(ctx, libraryActions, map[string]any{"action": "cancel", "model": id, "target_revision": revision, "keep_partial": true})
}

func (l *Library) transferWeights(ctx context.Context, client *KitClient, gen uint64, id string, g weightGrant, apply bool) string {
	req := map[string]any{"action": "upgrade_variant", "model": id, "target_model": id, "target_revision": g.Revision}
	if apply {
		req["apply_staged"] = true
	} else {
		req["stage_only"] = true
	}
	if ctx.Err() != nil || l.toolHandle.Generation() != gen {
		return "preempted"
	}
	if apply {
		var stop context.CancelFunc
		ctx, stop = context.WithTimeout(ctx, 5*time.Second)
		defer stop()
	}
	job, err := client.startJob(ctx, libraryActions, req)
	if err != nil {
		if !apply && ctx.Err() != nil {
			client.pauseWeights(id, g.Revision)
			return "preempted"
		}
		return "failed"
	}
	run := ctx
	if !apply {
		var cancel context.CancelFunc
		run, cancel = context.WithCancel(ctx)
		done := make(chan struct{})
		defer func() { cancel(); <-done }()
		go func() {
			defer close(done)
			ticker := time.NewTicker(5 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-run.Done():
					return
				case <-ticker.C:
					if l.weightBusy(run, gen) || (!g.anyNetwork && l.sampleNetworkCost(run) != "unmetered") {
						cancel()
						return
					}
					l.RefreshAsync()
				}
			}
		}()
	}
	result := "failed"
	code, err := job.follow(run, func(raw []byte) {
		var event struct {
			Type       string
			OK         bool
			Code       string
			Switched   bool
			Staged     bool
			RolledBack bool `json:"rolled_back"`
		}
		if json.Unmarshal(raw, &event) != nil {
			return
		}
		switch event.Type {
		case "result":
			if event.OK && (apply && event.Switched || !apply && event.Staged) {
				result = "success"
			}
		case "error":
			if !event.RolledBack && (event.Code == "JOB_RUNNING" || event.Code == "INVALID_STATE") {
				result = "busy"
			}
		}
	})
	if !apply && run.Err() != nil {
		client.pauseWeights(id, g.Revision)
		return "preempted"
	}
	if err != nil || code != 0 && result != "busy" {
		return "failed"
	}
	return result
}
