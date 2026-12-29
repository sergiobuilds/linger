package localmodels

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	maxByokListedModels    = 1000
	byokModelListTimeout   = 5 * time.Second
	maxByokConcurrentProbe = 4
)

// ProbeByokUpstream verifies the selected API and the advertised model metadata.
func ProbeByokUpstream(ctx context.Context, client *http.Client, endpoint ByokEndpoint) (ByokCredentials, error) {
	return probeByokUpstream(ctx, client, endpoint, true)
}

func probeByokUpstream(ctx context.Context, client *http.Client, endpoint ByokEndpoint, probeCapabilities bool) (ByokCredentials, error) {
	if !validByokProtocol(endpoint.Protocol) {
		return ByokCredentials{}, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Wire format is invalid."}
	}
	modelIDs := endpoint.effectiveModelIDs()
	if len(modelIDs) == 0 {
		return ByokCredentials{}, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Model ID is invalid."}
	}
	// Reserve at least half of the remaining budget for the connection checks.
	var listed []byokListedModel
	listBudget := byokModelListTimeout
	if deadline, ok := ctx.Deadline(); ok {
		listBudget = min(listBudget, time.Until(deadline)/2)
	}
	if listBudget > 250*time.Millisecond {
		listCtx, cancel := context.WithTimeout(ctx, listBudget)
		rows, err := fetchByokListedModels(listCtx, client, endpoint)
		cancel()
		if err == nil {
			listed = rows
		}
	}

	probeOne := func(probeCtx context.Context, index int, modelID string) (ByokModelConfig, error) {
		target := endpoint.forModel(modelID)
		window := target.ContextWindow
		if window == 0 {
			window = defaultByokContextWindow
		}
		if len(listed) > 0 {
			foundWindow, foundEfforts, levelsOnly := byokListedModelMetadata(listed, modelID)
			if !target.ExplicitContextWindow && foundWindow > 0 {
				window = foundWindow
			}
			if len(foundEfforts) > 0 {
				target.SupportedEfforts = foundEfforts
				target.LevelsOnly = levelsOnly
			}
		}

		savedCfg, wasSaved := endpoint.savedModels[modelID]
		// Primary model always verifies connectivity; during Apply (probeCapabilities=true),
		// already-saved secondary models on the same endpoint and key reuse their
		// verified connectivity and native JSON schema capability without extra billed probes.
		needsProbe := index == 0 || !probeCapabilities || !wasSaved
		effort := target.requestEffort()
		nativeJSONSchema := ""
		if wasSaved {
			nativeJSONSchema = savedCfg.NativeJSONSchema
		}
		if needsProbe {
			if err := checkByokConnection(probeCtx, client, target, effort); err != nil {
				return ByokModelConfig{}, err
			}
			if probeCapabilities && target.Protocol == "openai-chat" {
				nativeJSONSchema = probeByokSchema(probeCtx, client, target, effort)
			}
		} else if probeCapabilities && target.Protocol == "openai-chat" && nativeJSONSchema == "" {
			nativeJSONSchema = probeByokSchema(probeCtx, client, target, effort)
		}

		return ByokModelConfig{
			ModelID:               modelID,
			ContextWindow:         window,
			ExplicitContextWindow: target.ExplicitContextWindow,
			ThinkingControl:       target.ThinkingControl,
			SupportedEfforts:      slices.Clone(target.SupportedEfforts),
			LevelsOnly:            target.LevelsOnly,
			NativeJSONSchema:      normalizePiNativeJSONSchema(nativeJSONSchema),
		}, nil
	}

	results := make([]ByokModelConfig, len(modelIDs))
	if len(modelIDs) == 1 {
		cfg, err := probeOne(ctx, 0, modelIDs[0])
		if err != nil {
			return ByokCredentials{}, err
		}
		results[0] = cfg
	} else {
		probeCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		var (
			errMu    sync.Mutex
			firstErr error
		)
		recordErr := func(err error) {
			if err == nil {
				return
			}
			errMu.Lock()
			if firstErr == nil || (errors.Is(firstErr, context.Canceled) && !errors.Is(err, context.Canceled)) {
				firstErr = err
			}
			errMu.Unlock()
			cancel()
		}
		sem := make(chan struct{}, maxByokConcurrentProbe)
		var wg sync.WaitGroup
		for i, modelID := range modelIDs {
			wg.Add(1)
			go func(idx int, id string) {
				defer wg.Done()
				select {
				case sem <- struct{}{}:
				case <-probeCtx.Done():
					return
				}
				defer func() { <-sem }()
				cfg, err := probeOne(probeCtx, idx, id)
				if err != nil {
					recordErr(err)
					return
				}
				results[idx] = cfg
			}(i, modelID)
		}
		wg.Wait()
		if firstErr != nil {
			return ByokCredentials{}, firstErr
		}
		if err := ctx.Err(); err != nil {
			return ByokCredentials{}, err
		}
	}

	primary := results[0]
	creds := ByokCredentials{
		Schema:                byokCredentialsSchema,
		Protocol:              endpoint.Protocol,
		BaseURL:               endpoint.BaseURL,
		Path:                  endpoint.Path,
		Endpoint:              endpoint.Endpoint,
		APIKey:                endpoint.APIKey,
		ModelID:               primary.ModelID,
		ContextWindow:         primary.ContextWindow,
		ExplicitContextWindow: primary.ExplicitContextWindow,
		ThinkingControl:       primary.ThinkingControl,
		SupportedEfforts:      slices.Clone(primary.SupportedEfforts),
		LevelsOnly:            primary.LevelsOnly,
		Concurrency:           endpoint.Concurrency,
		LegacySlots:           endpoint.legacySlots,
		NativeJSONSchema:      primary.NativeJSONSchema,
		Models:                results,
		KeySaved:              endpoint.APIKey != "",
	}
	creds.normalizeModels()
	return creds, nil
}

func checkByokConnection(ctx context.Context, client *http.Client, endpoint ByokEndpoint, effort string) error {
	body := map[string]any{"model": endpoint.ModelID}
	switch endpoint.Protocol {
	case "openai-responses":
		body["input"] = "Reply with OK."
		body["stream"] = false
		if effort != "" {
			body["reasoning"] = map[string]string{"effort": effort}
		}
	case "openai-chat":
		// Output token limits are optional on Chat Completions; newer OpenAI
		// models reject max_tokens while older compatible gateways reject
		// max_completion_tokens, so omit both on the minimal probe.
		body["messages"] = []map[string]string{{"role": "user", "content": "Reply with OK."}}
		body["stream"] = false
		endpoint.setChatEffort(body, effort)
	case "anthropic":
		// Anthropic Messages requires max_tokens on every request.
		body["messages"] = []map[string]string{{"role": "user", "content": "Reply with OK."}}
		body["max_tokens"] = 16
	}

	reqURL := endpoint.RequestURL()
	doc, err := callByokJSON(ctx, client, http.MethodPost, reqURL, endpoint.Protocol, endpoint.APIKey, body)
	if err != nil {
		return err
	}
	replyField := byokProtocolReplyFields[endpoint.Protocol]
	if _, ok := doc[replyField].([]any); !ok {
		return &ModelSourceError{
			Code:    "BYOK_UPSTREAM_REJECTED",
			Message: sanitizeModelSourceMessage(fmt.Sprintf("%s answered in an unexpected format.", reqURL), "The BYOK endpoint answered in an unexpected format.", endpoint.APIKey),
		}
	}
	return nil
}

type byokListedModel struct {
	Item             wire.ByokModelListModelsItem
	SupportedEfforts []string
	LevelsOnly       bool
}

// ListByokModels queries the endpoint's /models address and returns the sorted
// model list.
func ListByokModels(ctx context.Context, client *http.Client, endpoint ByokEndpoint) (wire.ByokModelList, error) {
	listed, err := fetchByokListedModels(ctx, client, endpoint)
	if err != nil {
		return wire.ByokModelList{}, err
	}
	sort.Slice(listed, func(i, j int) bool { return listed[i].Item.ID < listed[j].Item.ID })
	rows := make([]wire.ByokModelListModelsItem, min(len(listed), maxByokListedModels))
	for i := range rows {
		rows[i] = listed[i].Item
	}
	return wire.ByokModelList{URL: endpoint.ModelsURL(), Models: rows}, nil
}

func fetchByokListedModels(ctx context.Context, client *http.Client, endpoint ByokEndpoint) ([]byokListedModel, error) {
	targetURL := endpoint.ModelsURL()
	doc, err := callByokJSON(ctx, client, http.MethodGet, targetURL, endpoint.Protocol, endpoint.APIKey, nil)
	if err != nil {
		return nil, err
	}
	rows := extractByokListedModels(doc)
	if len(rows) == 0 {
		return nil, &ModelSourceError{
			Code:    "BYOK_UPSTREAM_REJECTED",
			Message: sanitizeModelSourceMessage(fmt.Sprintf("%s listed no models.", targetURL), "The BYOK endpoint listed no models.", endpoint.APIKey),
		}
	}
	return rows, nil
}

func extractByokListedModels(doc map[string]any) []byokListedModel {
	if doc == nil {
		return nil
	}
	rawRows, ok := doc["data"].([]any)
	if !ok {
		return nil
	}
	models := make([]byokListedModel, 0, len(rawRows))
	for _, entry := range rawRows {
		row, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		id, _ := row["id"].(string)
		if id == "" {
			continue
		}
		item := wire.ByokModelListModelsItem{ID: id}
		if name, ok := row["name"].(string); ok && name != "" && name != id {
			item.Name = name
		} else if displayName, ok := row["display_name"].(string); ok && displayName != "" && displayName != id {
			item.Name = displayName
		}
		meta, _ := row["meta"].(map[string]any)
		for _, raw := range []any{row["context_length"], row["context_window"], row["max_input_tokens"], row["max_model_len"], meta["n_ctx"]} {
			if n, ok := raw.(float64); ok && n >= 1 && n <= float64(maxByokContextWindow) && n == float64(uint64(n)) {
				value := uint64(n)
				item.ContextWindow = &value
				break
			}
		}
		var efforts []string
		var levelsOnly bool
		for _, key := range []string{"supported_reasoning_efforts", "reasoning_efforts", "reasoning_levels", "supported_reasoning_levels"} {
			if efforts = sanitizeByokEfforts(row[key]); len(efforts) > 0 {
				// A level list alone does not establish support for the effort parameter.
				levelsOnly = strings.HasSuffix(key, "_levels")
				break
			}
		}
		models = append(models, byokListedModel{Item: item, SupportedEfforts: efforts, LevelsOnly: levelsOnly})
	}
	return models
}

var byokLevels = []string{"minimal", "low", "medium", "high", "xhigh", "max"}

// Only replay explicit options from an existing profile. New endpoints use
// protocol metadata and never need engine discovery.
const savedChatTemplate = "qwen_chat_template"
const savedEffortOff = "reasoning_effort_none"

func (e ByokEndpoint) setChatEffort(body map[string]any, effort string) {
	switch e.ThinkingControl {
	case savedChatTemplate:
		body["chat_template_kwargs"] = map[string]bool{"enable_thinking": false}
	case savedEffortOff:
		body["reasoning_effort"] = "none"
	default:
		if effort != "" {
			body["reasoning_effort"] = effort
		}
	}
}

func (e ByokEndpoint) requestEffort() string {
	if e.LevelsOnly {
		return ""
	}
	efforts := e.SupportedEfforts
	if slices.Contains(efforts, "none") {
		return "none"
	}
	for _, level := range byokLevels {
		if slices.Contains(efforts, level) {
			return level
		}
	}
	return ""
}

func sanitizeByokEfforts(raw any) []string {
	var efforts []string
	add := func(value string) {
		effort := CanonicalReasoningEffort(value)
		if (effort == "none" || slices.Contains(byokLevels, effort)) && !slices.Contains(efforts, effort) {
			efforts = append(efforts, effort)
		}
	}
	switch values := raw.(type) {
	case []any:
		for _, value := range values {
			if level, ok := value.(map[string]any); ok {
				value = level["effort"]
			}
			if s, ok := value.(string); ok {
				add(s)
			}
		}
	case []string:
		for _, value := range values {
			add(value)
		}
	}
	return efforts
}

func byokListedModelMetadata(rows []byokListedModel, target string) (window uint64, efforts []string, levelsOnly bool) {
	// Provider prefixes are part of the model ID. Only a unique full ID can
	// stand in for a case-sensitive match.
	match := slices.IndexFunc(rows, func(row byokListedModel) bool { return row.Item.ID == target })
	if match < 0 {
		for i, row := range rows {
			if !strings.EqualFold(row.Item.ID, target) {
				continue
			}
			if match >= 0 {
				return 0, nil, false
			}
			match = i
		}
	}
	if match < 0 {
		return 0, nil, false
	}
	row := rows[match]
	if row.Item.ContextWindow != nil {
		window = *row.Item.ContextWindow
	}
	return window, row.SupportedEfforts, row.LevelsOnly
}

// CanonicalReasoningEffort normalizes a reasoning effort name to lowercase and
// maps the legacy "off" alias to "none".
func CanonicalReasoningEffort(raw string) string {
	normalized := strings.ToLower(strings.TrimSpace(raw))
	if normalized == "off" {
		return "none"
	}
	return normalized
}
