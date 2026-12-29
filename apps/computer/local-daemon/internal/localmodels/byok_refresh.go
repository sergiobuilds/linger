package localmodels

import (
	"context"
	"log/slog"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// RefreshAutomaticByokWindow lets the next idle discovery recover a missing
// or stale automatic window without changing a manual or legacy pin.
func (m *ModelSource) RefreshAutomaticByokWindow(ctx context.Context) {
	if m == nil || m.stateDir == "" || m.oneShot || ctx.Err() != nil {
		return
	}
	m.mu.Lock()
	gen, closed := m.byokGeneration, m.closed
	m.mu.Unlock()
	overlay := ReadOverlay(m.stateDir)
	if closed || overlay == nil || overlay.Mode != "byok" {
		return
	}
	creds, err := overlay.EndpointCredentials(m.stateDir)
	if err != nil || creds == nil {
		return
	}
	endpoint, err := creds.probeEndpoint()
	if err != nil {
		return
	}
	hasAutoWindow := false
	for _, model := range creds.EffectiveModels() {
		if !model.ExplicitContextWindow {
			hasAutoWindow = true
			break
		}
	}
	if !hasAutoWindow {
		return
	}

	listCtx, cancel := context.WithTimeout(ctx, byokModelListTimeout)
	defer cancel()
	rows, _ := fetchByokListedModels(listCtx, m.httpClient, endpoint)
	if len(rows) == 0 {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || m.byokGeneration != gen || ctx.Err() != nil {
		return
	}
	// Merge into the latest saved credentials so a newly pinned window
	// survives the network round trip.
	updated, err := overlay.EndpointCredentials(m.stateDir)
	if err != nil || !endpoint.matchesEndpoint(updated) {
		return
	}
	if now := ReadOverlay(m.stateDir); now == nil || now.Mode != "byok" || now.HostedEndpoint != overlay.HostedEndpoint {
		return
	}
	models := updated.EffectiveModels()
	changed := false
	for i := range models {
		if models[i].ExplicitContextWindow {
			continue
		}
		window, _, _ := byokListedModelMetadata(rows, models[i].ModelID)
		if window > 0 && models[i].ContextWindow != window {
			models[i].ContextWindow = window
			changed = true
		}
	}
	if !changed {
		return
	}
	updated.Models = models
	updated.normalizeModels()
	_, err = m.withSettingsSyncWriteLocked(func() (wire.ModelSourceStatus, error) {
		if err := ctx.Err(); err != nil {
			return wire.ModelSourceStatus{}, err
		}
		if err := SaveByokCredentials(m.stateDir, *updated); err != nil {
			return wire.ModelSourceStatus{}, err
		}
		return m.materializeByokLocked(*updated, m.readExecutableRuntimePaths())
	})
	if err != nil {
		slog.Warn("model_source.byok_metadata_refresh_failed", "error", err)
	}
}
