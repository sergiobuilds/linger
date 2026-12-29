package localmodels

import (
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	byokCredentialsSchema   = "localmodels.byok-credentials/v2"
	byokCredentialsV1Schema = "localmodels.byok-credentials/v1"
	byokCredentialsFileName = "byok.json"
	selfHostedStateFileName = "self-hosted.json"

	defaultByokContextWindow = uint64(131072)
	maxByokContextWindow     = uint64(2147483647)
	minByokConcurrency       = uint64(1)
	maxByokConcurrency       = uint64(32)
	maxByokEnabledModels     = 64
)

// ByokModelConfig holds per-model metadata persisted for one enabled model on
// a BYOK or self-hosted endpoint.
type ByokModelConfig struct {
	ModelID               string   `json:"model_id"`
	ContextWindow         uint64   `json:"context_window"`
	ExplicitContextWindow bool     `json:"explicit_context_window"`
	ThinkingControl       string   `json:"thinking_control,omitempty"`
	SupportedEfforts      []string `json:"supported_efforts,omitempty"`
	LevelsOnly            bool     `json:"reasoning_levels_only,omitempty"`
	NativeJSONSchema      string   `json:"native_json_schema,omitempty"`
}

// ByokCredentials holds validated BYOK endpoint settings persisted in
// <state_dir>/byok.json with owner-only permissions.
type ByokCredentials struct {
	selfHosted            bool
	Schema                string   `json:"schema"`
	Protocol              string   `json:"protocol"`
	BaseURL               string   `json:"base_url"`
	Path                  string   `json:"path"`
	Endpoint              string   `json:"endpoint"`
	APIKey                string   `json:"api_key"`
	ModelID               string   `json:"model_id"`
	ContextWindow         uint64   `json:"context_window"`
	ExplicitContextWindow bool     `json:"explicit_context_window"`
	ThinkingControl       string   `json:"thinking_control,omitempty"`
	SupportedEfforts      []string `json:"supported_efforts,omitempty"`
	LevelsOnly            bool     `json:"reasoning_levels_only,omitempty"`
	Concurrency           uint64   `json:"concurrency,omitempty"`
	// Retain saved capacity across metadata refreshes. New endpoints never probe it.
	LegacySlots uint64 `json:"probed_slots,omitempty"`

	NativeJSONSchema string `json:"native_json_schema,omitempty"`

	// Models persists all enabled models when more than one model is active on
	// this endpoint. Index 0 matches the top-level primary ModelID fields.
	Models []ByokModelConfig `json:"models,omitempty"`

	KeySaved bool `json:"key_saved"`
}

func cloneByokModelConfig(m ByokModelConfig) ByokModelConfig {
	m.SupportedEfforts = slices.Clone(m.SupportedEfforts)
	return m
}

func (c ByokCredentials) clone() ByokCredentials {
	c.SupportedEfforts = slices.Clone(c.SupportedEfforts)
	if len(c.Models) > 0 {
		models := make([]ByokModelConfig, len(c.Models))
		for i, m := range c.Models {
			models[i] = cloneByokModelConfig(m)
		}
		c.Models = models
	}
	return c
}

func normalizeByokModelConfig(m ByokModelConfig) ByokModelConfig {
	m.ModelID = strings.TrimSpace(m.ModelID)
	if m.ContextWindow == 0 || m.ContextWindow > maxByokContextWindow {
		m.ContextWindow = defaultByokContextWindow
	}
	m.SupportedEfforts = sanitizeByokEfforts(m.SupportedEfforts)
	m.NativeJSONSchema = normalizePiNativeJSONSchema(m.NativeJSONSchema)
	return m
}

func (c ByokCredentials) primaryModelConfig() ByokModelConfig {
	return normalizeByokModelConfig(ByokModelConfig{
		ModelID:               c.ModelID,
		ContextWindow:         c.ContextWindow,
		ExplicitContextWindow: c.ExplicitContextWindow,
		ThinkingControl:       c.ThinkingControl,
		SupportedEfforts:      c.SupportedEfforts,
		LevelsOnly:            c.LevelsOnly,
		NativeJSONSchema:      c.NativeJSONSchema,
	})
}

// EffectiveModels returns the normalized list of enabled models on this
// endpoint with the primary ModelID first. Single-model credentials without
// Models populated synthesize a 1-element slice from the top-level fields.
func (c ByokCredentials) EffectiveModels() []ByokModelConfig {
	primaryID := strings.TrimSpace(c.ModelID)
	if len(c.Models) == 0 {
		if primaryID == "" {
			return nil
		}
		return []ByokModelConfig{c.primaryModelConfig()}
	}
	seen := make(map[string]struct{}, len(c.Models)+1)
	out := make([]ByokModelConfig, 0, len(c.Models))
	primaryIdx := -1
	for _, raw := range c.Models {
		m := normalizeByokModelConfig(raw)
		if m.ModelID == "" {
			continue
		}
		if _, dup := seen[m.ModelID]; dup {
			continue
		}
		seen[m.ModelID] = struct{}{}
		if m.ModelID == primaryID {
			primaryIdx = len(out)
		}
		out = append(out, m)
		if len(out) >= maxByokEnabledModels {
			break
		}
	}
	if primaryID != "" {
		if primaryIdx > 0 {
			primary := out[primaryIdx]
			copy(out[1:primaryIdx+1], out[:primaryIdx])
			out[0] = primary
		} else if primaryIdx < 0 {
			if len(out) >= maxByokEnabledModels {
				out = out[:maxByokEnabledModels-1]
			}
			out = append([]ByokModelConfig{c.primaryModelConfig()}, out...)
		}
	}
	return out
}

// EnabledModelIDs returns the ordered unique enabled model IDs on this endpoint.
func (c ByokCredentials) EnabledModelIDs() []string {
	models := c.EffectiveModels()
	if len(models) == 0 {
		return nil
	}
	ids := make([]string, len(models))
	for i, m := range models {
		ids[i] = m.ModelID
	}
	return ids
}

// ModelConfig looks up the per-model configuration for modelID.
func (c ByokCredentials) ModelConfig(modelID string) (ByokModelConfig, bool) {
	trimmed := strings.TrimSpace(modelID)
	for _, m := range c.EffectiveModels() {
		if m.ModelID == trimmed {
			return m, true
		}
	}
	return ByokModelConfig{}, false
}

// HasModel reports whether modelID is enabled on this endpoint.
func (c ByokCredentials) HasModel(modelID string) bool {
	_, ok := c.ModelConfig(modelID)
	return ok
}

// ModelSelector returns the qualified Pi selector for one enabled model ID.
func (c ByokCredentials) ModelSelector(modelID string) string {
	return c.providerID() + "/" + modelID
}

// MatchesSelector reports whether selector identifies any enabled model on
// this endpoint.
func (c ByokCredentials) MatchesSelector(selector string) bool {
	provider, modelID, ok := strings.Cut(strings.TrimSpace(selector), "/")
	return ok && provider == c.providerID() && c.HasModel(modelID)
}

func (c ByokCredentials) modelCredentials(m ByokModelConfig) ByokCredentials {
	normalized := normalizeByokModelConfig(m)
	out := c
	out.ModelID = normalized.ModelID
	out.ContextWindow = normalized.ContextWindow
	out.ExplicitContextWindow = normalized.ExplicitContextWindow
	out.ThinkingControl = normalized.ThinkingControl
	out.SupportedEfforts = slices.Clone(normalized.SupportedEfforts)
	out.LevelsOnly = normalized.LevelsOnly
	out.NativeJSONSchema = normalized.NativeJSONSchema
	return out
}

func (c *ByokCredentials) normalizeModels() {
	models := c.EffectiveModels()
	if len(models) == 0 {
		c.Models = nil
		return
	}
	primary := models[0]
	c.ModelID = primary.ModelID
	c.ContextWindow = primary.ContextWindow
	c.ExplicitContextWindow = primary.ExplicitContextWindow
	c.ThinkingControl = primary.ThinkingControl
	c.SupportedEfforts = slices.Clone(primary.SupportedEfforts)
	c.LevelsOnly = primary.LevelsOnly
	c.NativeJSONSchema = primary.NativeJSONSchema
	if len(models) > 1 {
		c.Models = models
	} else {
		c.Models = nil
	}
}

// EffectiveConcurrency prefers a manual limit, then a saved legacy limit.
// Zero leaves scheduling to the runtime.
func (c *ByokCredentials) EffectiveConcurrency() uint64 {
	if c == nil {
		return 0
	}
	if c.Concurrency >= minByokConcurrency {
		return min(c.Concurrency, maxByokConcurrency)
	}
	return c.LegacySlots
}

// RequestURL returns the concrete upstream URL where inference requests go.
func (c ByokCredentials) RequestURL() string {
	return c.BaseURL + c.Path + c.Endpoint
}

// ModelsURL returns the concrete upstream URL that lists available models.
func (c ByokCredentials) ModelsURL() string {
	return c.BaseURL + c.Path + "/models"
}

// LoadByokCredentials reads only the saved BYOK account, regardless of the active source.
func LoadByokCredentials(stateDir string) (*ByokCredentials, error) {
	return loadEndpointCredentials(stateDir, false)
}

// EndpointCredentials returns the credentials for the selected Pi endpoint.
func (s *OverlayState) EndpointCredentials(stateDir string) (*ByokCredentials, error) {
	return loadEndpointCredentials(stateDir, s != nil && s.HostedEndpoint)
}

// EndpointCapabilities describes each enabled model of each saved endpoint,
// active or not.
func EndpointCapabilities(stateDir string) []PiCapabilities {
	var endpoints []PiCapabilities
	for _, hosted := range []bool{false, true} {
		if creds, _ := loadEndpointCredentials(stateDir, hosted); creds != nil {
			endpoints = append(endpoints, creds.AllPiCapabilities()...)
		}
	}
	return endpoints
}

func (c ByokCredentials) providerID() string {
	if c.selfHosted {
		return endpointProvider(byokPiProviderID+"-", c.BaseURL, c.ModelID)
	}
	return byokPiProviderID
}

func (c ByokCredentials) selector() string { return c.ModelSelector(c.ModelID) }

func credentialsPath(stateDir string, hosted bool) string {
	if hosted {
		return filepath.Join(stateDir, selfHostedStateFileName)
	}
	return filepath.Join(stateDir, byokCredentialsFileName)
}

func loadEndpointCredentials(stateDir string, hosted bool) (*ByokCredentials, error) {
	if stateDir == "" {
		return nil, nil
	}
	path := credentialsPath(stateDir, hosted)

	cacheGen := byokCredentialsCache.snapshotGen()
	info, statErr := os.Lstat(path)
	if statErr != nil {
		byokCredentialsCache.invalidate(path)
		if errors.Is(statErr, os.ErrNotExist) {
			return nil, nil
		}
	} else if info.Mode().IsRegular() {
		// On Windows, os.Lstat does not inspect NTFS ACLs, owner SIDs, or hard
		// links, so always run privatefs validation rather than serving cached
		// BYOK secrets from metadata alone.
		if runtime.GOOS != "windows" {
			if cached, ok := byokCredentialsCache.get(path, info); ok {
				cloned := cached.clone()
				return &cloned, nil
			}
		}
	} else {
		byokCredentialsCache.invalidate(path)
	}
	byokCredentialsCache.loads.Add(1)
	if statErr == nil && info.Mode().IsRegular() {
		// Tighten legacy 0644 or Windows inherited-ACL byok.json files owned by
		// the current user before strict privatefs.ReadFile validation.
		_ = privatefs.ProtectFile(path)
	}
	preReadInfo, preReadErr := os.Lstat(path)
	raw, err := privatefs.ReadFile(path, 128*1024)
	if errors.Is(err, os.ErrNotExist) {
		byokCredentialsCache.invalidate(path)
		return nil, nil
	}
	if err != nil {
		byokCredentialsCache.invalidate(path)
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials could not be read."}
	}
	type rawModelConfig struct {
		ModelID               string `json:"model_id"`
		ContextWindow         uint64 `json:"context_window"`
		ExplicitContextWindow *bool  `json:"explicit_context_window"`
		ThinkingControl       string `json:"thinking_control"`
		SupportedEfforts      any    `json:"supported_efforts"`
		LevelsOnly            bool   `json:"reasoning_levels_only"`
		NativeJSONSchema      string `json:"native_json_schema"`
	}
	var doc struct {
		Schema                string           `json:"schema"`
		Protocol              string           `json:"protocol"`
		BaseURL               string           `json:"base_url"`
		UpstreamURL           string           `json:"upstream_url"`
		Path                  string           `json:"path"`
		Endpoint              string           `json:"endpoint"`
		APIKey                string           `json:"api_key"`
		ModelID               string           `json:"model_id"`
		ContextWindow         uint64           `json:"context_window"`
		ExplicitContextWindow *bool            `json:"explicit_context_window"`
		ThinkingControl       string           `json:"thinking_control"`
		SupportedEfforts      any              `json:"supported_efforts"`
		LevelsOnly            bool             `json:"reasoning_levels_only"`
		Concurrency           uint64           `json:"concurrency"`
		LegacySlots           json.RawMessage  `json:"probed_slots"`
		NativeJSONSchema      string           `json:"native_json_schema"`
		Models                []rawModelConfig `json:"models"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil || !validByokProtocol(doc.Protocol) {
		byokCredentialsCache.invalidate(path)
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials are invalid."}
	}
	converted := false
	switch doc.Schema {
	case byokCredentialsSchema:
	case byokCredentialsV1Schema:
		converted = true
		doc.Schema = byokCredentialsSchema
		doc.BaseURL, doc.Path = splitByokV1UpstreamURL(doc.UpstreamURL)
		doc.Endpoint = byokProtocolEndpoints[doc.Protocol]
	default:
		byokCredentialsCache.invalidate(path)
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials are invalid."}
	}
	baseURL, err := ValidateByokURL(doc.BaseURL)
	if err != nil {
		byokCredentialsCache.invalidate(path)
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials are invalid."}
	}
	urlPath, err := validateByokURLPath(doc.Path, "Path")
	if err != nil {
		byokCredentialsCache.invalidate(path)
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials are invalid."}
	}
	endpoint, err := validateByokURLPath(doc.Endpoint, "Endpoint")
	if err != nil {
		byokCredentialsCache.invalidate(path)
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials are invalid."}
	}
	modelID := strings.TrimSpace(doc.ModelID)
	if !byokModelIDPattern.MatchString(modelID) {
		byokCredentialsCache.invalidate(path)
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK model ID is invalid."}
	}
	window := doc.ContextWindow
	// Legacy files did not record whether the owner chose the saved window.
	// Protect any positive value until a new save opts into automatic sizing.
	explicitWindow := window > 0
	if doc.ExplicitContextWindow != nil {
		explicitWindow = *doc.ExplicitContextWindow
	}
	if window == 0 || window > maxByokContextWindow {
		window = defaultByokContextWindow
	}
	var legacySlots uint64
	if len(doc.LegacySlots) > 0 {
		if err := json.Unmarshal(doc.LegacySlots, &legacySlots); err != nil || legacySlots > maxByokConcurrency {
			legacySlots = 0
		}
	}

	var parsedModels []ByokModelConfig
	if len(doc.Models) > 0 {
		parsedModels = make([]ByokModelConfig, 0, len(doc.Models))
		for _, item := range doc.Models {
			id := strings.TrimSpace(item.ModelID)
			if !byokModelIDPattern.MatchString(id) {
				byokCredentialsCache.invalidate(path)
				return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK model ID is invalid."}
			}
			itemWindow := item.ContextWindow
			itemExplicit := itemWindow > 0
			if item.ExplicitContextWindow != nil {
				itemExplicit = *item.ExplicitContextWindow
			}
			if itemWindow == 0 || itemWindow > maxByokContextWindow {
				itemWindow = defaultByokContextWindow
			}
			parsedModels = append(parsedModels, ByokModelConfig{
				ModelID:               id,
				ContextWindow:         itemWindow,
				ExplicitContextWindow: itemExplicit,
				ThinkingControl:       item.ThinkingControl,
				SupportedEfforts:      sanitizeByokEfforts(item.SupportedEfforts),
				LevelsOnly:            item.LevelsOnly,
				NativeJSONSchema:      normalizePiNativeJSONSchema(item.NativeJSONSchema),
			})
		}
	}

	creds := &ByokCredentials{
		selfHosted:            hosted,
		Schema:                byokCredentialsSchema,
		Protocol:              doc.Protocol,
		BaseURL:               baseURL,
		Path:                  urlPath,
		Endpoint:              endpoint,
		APIKey:                doc.APIKey,
		ModelID:               modelID,
		ContextWindow:         window,
		ExplicitContextWindow: explicitWindow,
		ThinkingControl:       doc.ThinkingControl,
		SupportedEfforts:      sanitizeByokEfforts(doc.SupportedEfforts),
		LevelsOnly:            doc.LevelsOnly,
		Concurrency:           min(doc.Concurrency, maxByokConcurrency),
		LegacySlots:           legacySlots,

		NativeJSONSchema: normalizePiNativeJSONSchema(doc.NativeJSONSchema),
		Models:           parsedModels,
		KeySaved:         doc.APIKey != "",
	}
	creds.normalizeModels()
	if converted {
		_ = SaveByokCredentials(stateDir, *creds)
		return creds, nil
	}
	if runtime.GOOS != "windows" && preReadErr == nil && preReadInfo.Mode().IsRegular() {
		if postReadInfo, postErr := os.Lstat(path); postErr == nil && postReadInfo.Mode().IsRegular() && sameStatInfo(preReadInfo, postReadInfo) {
			byokCredentialsCache.setIfGen(path, postReadInfo, creds.clone(), cacheGen)
		}
	}
	return creds, nil
}

// SaveByokCredentials atomically persists BYOK credentials with owner-only
// permissions in the selected source's private file.
func SaveByokCredentials(stateDir string, creds ByokCredentials) error {
	if stateDir == "" {
		return &ModelSourceError{Code: CodeToolFailed, Message: "Model source state directory is not configured."}
	}
	creds.Schema = byokCredentialsSchema
	creds.normalizeModels()
	creds.KeySaved = creds.APIKey != ""
	path := credentialsPath(stateDir, creds.selfHosted)
	err := writePrivateJSON(path, creds)
	byokCredentialsCache.invalidate(path)
	if err != nil {
		return &ModelSourceError{Code: CodeToolFailed, Message: "Could not save BYOK credentials on this Computer."}
	}
	return nil
}

// ByokSummaryFrom returns redacted BYOK metadata safe to expose across RPC and UI boundaries.
func ByokSummaryFrom(creds *ByokCredentials) wire.ByokSummary {
	if creds == nil {
		return wire.ByokSummary{Configured: false, KeySaved: false}
	}
	window := creds.ContextWindow
	summary := wire.ByokSummary{
		Configured:    true,
		Protocol:      creds.Protocol,
		BaseURL:       creds.BaseURL,
		Path:          creds.Path,
		Endpoint:      creds.Endpoint,
		ModelID:       creds.ModelID,
		ContextWindow: &window,
		KeySaved:      creds.KeySaved,
	}
	if ids := creds.EnabledModelIDs(); len(ids) > 1 {
		summary.ModelIDs = ids
	}
	if creds.Concurrency >= minByokConcurrency && creds.Concurrency <= maxByokConcurrency {
		c := creds.Concurrency
		summary.Concurrency = &c
	}
	return summary
}

// splitByokV1UpstreamURL separates a v1 upstream_url into an origin base_url
// and path prefix (defaulting empty path to /v1) so an upstream_url that
// already includes /v1 does not double into /v1/v1 on migration.
func splitByokV1UpstreamURL(raw string) (baseURL, urlPath string) {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" ||
		parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return raw, "/v1"
	}
	baseURL = parsed.Scheme + "://" + parsed.Host
	p := strings.TrimRight(parsed.Path, "/")
	if p == "" {
		return baseURL, "/v1"
	}
	return baseURL, p
}
