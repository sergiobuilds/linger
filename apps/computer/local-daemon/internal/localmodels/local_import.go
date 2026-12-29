package localmodels

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	localImportDiscoverSchema = "localmodels.library-local-discover/v1"
	localImportSchema         = "localmodels.library-local-import/v1"
	localRelinkSchema         = "localmodels.library-local-relink/v1"
	localRootsSchema          = "localmodels.library-local-roots/v1"

	maxLocalImportStdinBytes       = 256 << 10
	maxLocalImportStdoutBytes      = 4 << 20
	maxLocalImportPathRunes        = 4096
	maxLocalImportDisplayNameRunes = 120
	maxLocalImportPaths            = 32
	maxLocalImportSources          = 16
	maxLocalImportDepth            = 10
	maxPiModelBytes                = 200
)

var localImportSplitSuffixRe = regexp.MustCompile(`(?i)-\d{5}-of-\d{5}$`)

var (
	localImportAllowedErrorCodes = []string{
		"LOCAL_PATH_INVALID",
		"LOCAL_PATH_FORBIDDEN",
		"LOCAL_PATH_NOT_FOUND",
		"DATALESS_CLOUD_FILE",
		"NOT_A_GGUF_FILE",
		"SHARDS_INCOMPLETE",
		"LOCAL_IMPORT_UNSUPPORTED",
		"MODEL_UNKNOWN",
		"INVALID_STATE",
		"JOB_RUNNING",
		"CANCELLED",
	}
	localImportDiscoverModes = []string{"auto", "directory", "file"}
)

// LocalImportError reports a structured refusal or failure from
// `localmodels library local {discover,import,relink,roots}`.
type LocalImportError struct {
	Code      string
	Message   string
	Retryable bool
}

// Error returns a concise summary of the local-import failure.
func (e *LocalImportError) Error() string {
	if e == nil {
		return ""
	}
	if e.Message != "" {
		return e.Code + ": " + e.Message
	}
	return e.Code
}

// LocalImportDiscoverRequest configures a read-only local GGUF discovery scan.
type LocalImportDiscoverRequest struct {
	Mode              string
	Path              string
	Paths             []string
	IncludeTier1      *bool
	IncludeSavedRoots *bool
	Sources           []string
	MaxDepth          *uint64
}

// LocalImportRegisterRequest configures a zero-copy external GGUF registration.
type LocalImportRegisterRequest struct {
	PrimaryPath string
	MmprojPath  string
	DisplayName string
	SourceTool  string
	SourceLabel string
}

// LocalImportRelinkRequest rebinds an existing imported model to new external files.
type LocalImportRelinkRequest struct {
	ModelID     string
	PrimaryPath string
	MmprojPath  string
	ClearMmproj bool
}

// SupportsLocalImport reports whether the installed localmodels Kit ships the
// `library local {discover,import,relink,roots}` CLI module.
func (t *Tool) SupportsLocalImport() bool {
	return t != nil && t.installed() && t.hasModule("library_local_cli.py")
}

func populateLocalImportCapability(snapshot *wire.LocalModelsSnapshot, tool *Tool) {
	if snapshot == nil {
		return
	}
	supported := tool.SupportsLocalImport()
	snapshot.LocalImportSupported = &supported
}

func hasControlBytes(value string) bool {
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func validateLocalImportPath(raw string, field string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", &LocalImportError{Code: "LOCAL_PATH_INVALID", Message: field + " is required"}
	}
	if utf8.RuneCountInString(trimmed) > maxLocalImportPathRunes || hasControlBytes(trimmed) {
		return "", &LocalImportError{Code: "LOCAL_PATH_INVALID", Message: field + " is invalid"}
	}
	return trimmed, nil
}

func validateOptionalLocalImportPath(raw string, field string) (string, error) {
	if strings.TrimSpace(raw) == "" {
		return "", nil
	}
	return validateLocalImportPath(raw, field)
}

func sanitizeLocalImportErrorMessage(message string, fallback string) string {
	cleaned := clip(strings.TrimSpace(redact.Text(message)), 2000)
	if cleaned == "" {
		return fallback
	}
	return cleaned
}

type rawLocalCLIErrorEnvelope struct {
	Schema string `json:"schema"`
	OK     bool   `json:"ok"`
	Error  *struct {
		Code      string `json:"code"`
		Message   string `json:"message"`
		Retryable bool   `json:"retryable"`
	} `json:"error"`
}

func decodeLocalImportCLIError(stdout, stderr []byte, exitCode int, subcommand string) *LocalImportError {
	if trimmed := bytes.TrimSpace(stdout); len(trimmed) > 0 {
		var env rawLocalCLIErrorEnvelope
		if json.Unmarshal(trimmed, &env) == nil && !env.OK && env.Error != nil {
			code := strings.TrimSpace(env.Error.Code)
			if !slices.Contains(localImportAllowedErrorCodes, code) {
				code = "LOCAL_IMPORT_FAILED"
			}
			return &LocalImportError{
				Code:      code,
				Message:   sanitizeLocalImportErrorMessage(env.Error.Message, "Local model "+subcommand+" failed."),
				Retryable: env.Error.Retryable,
			}
		}
	}
	fallback := fmt.Sprintf("Local model %s failed (exit %d).", subcommand, exitCode)
	if msg := strings.TrimSpace(string(stderr)); msg != "" {
		return &LocalImportError{
			Code:      "LOCAL_IMPORT_FAILED",
			Message:   sanitizeLocalImportErrorMessage(msg, fallback),
			Retryable: false,
		}
	}
	return &LocalImportError{Code: "LOCAL_IMPORT_FAILED", Message: fallback, Retryable: false}
}

func (l *Library) runLocalImportCLI(
	ctx context.Context,
	subcommand string,
	payload map[string]any,
	includeCachedFacts bool,
) ([]byte, error) {
	if l == nil {
		return nil, &LocalImportError{Code: "LOCAL_IMPORT_UNSUPPORTED", Message: "Local model library is unavailable."}
	}
	if l.isStoppingOrClosed() {
		return nil, &LocalImportError{Code: "CANCELLED", Message: "Local model supervision is stopping.", Retryable: true}
	}
	tool := l.currentTool()
	if tool == nil || !tool.installed() {
		return nil, &LocalImportError{Code: "LOCAL_IMPORT_UNSUPPORTED", Message: "The localmodels Kit is not installed on this Computer."}
	}
	if !tool.SupportsLocalImport() {
		return nil, &LocalImportError{Code: "LOCAL_IMPORT_UNSUPPORTED", Message: "Update the localmodels Kit on this Computer to import local GGUF models."}
	}
	stdin, err := json.Marshal(payload)
	if err != nil {
		return nil, &LocalImportError{Code: "LOCAL_PATH_INVALID", Message: "Could not encode local import request."}
	}
	if len(stdin) > maxLocalImportStdinBytes {
		return nil, &LocalImportError{Code: "LOCAL_PATH_INVALID", Message: "Local import request exceeds maximum size."}
	}
	args := []string{
		"-P", "-s", "-m", "localmodels",
		"library", "local", subcommand,
		"--config-stdin",
		"--base-dir", tool.BaseDirectory,
	}
	if includeCachedFacts {
		args = append(args, "--cached-facts")
	}
	args = append(args, "--json")

	stdout, stderr, exitCode, runErr := tool.runBuffered(
		ctx,
		l.environment,
		l.jobDirectory,
		"local-import-"+subcommand,
		maxLocalImportStdoutBytes,
		args,
		stdin,
	)
	if runErr != nil {
		if errors.Is(runErr, context.Canceled) || errors.Is(runErr, context.DeadlineExceeded) || ctx.Err() != nil {
			return nil, &LocalImportError{Code: "CANCELLED", Message: "Local model " + subcommand + " timed out or was cancelled.", Retryable: true}
		}
		return nil, &LocalImportError{
			Code:      "LOCAL_IMPORT_FAILED",
			Message:   sanitizeLocalImportErrorMessage(runErr.Error(), "Could not run localmodels "+subcommand+"."),
			Retryable: false,
		}
	}
	if exitCode != 0 {
		return nil, decodeLocalImportCLIError(stdout, stderr, exitCode, subcommand)
	}
	return stdout, nil
}

// DiscoverLocalModels runs a read-only local GGUF discovery scan across Tier 1
// tool folders, saved custom roots, or explicit directories/files.
func (l *Library) DiscoverLocalModels(ctx context.Context, req LocalImportDiscoverRequest) (wire.LocalModelImportDiscoverResult, error) {
	payload := map[string]any{}
	if mode := strings.TrimSpace(req.Mode); mode != "" {
		if !slices.Contains(localImportDiscoverModes, mode) {
			return wire.LocalModelImportDiscoverResult{}, &LocalImportError{Code: "LOCAL_PATH_INVALID", Message: "Invalid discovery mode."}
		}
		payload["mode"] = mode
	}
	if path, err := validateOptionalLocalImportPath(req.Path, "path"); err != nil {
		return wire.LocalModelImportDiscoverResult{}, err
	} else if path != "" {
		payload["path"] = path
	}
	if len(req.Paths) > maxLocalImportPaths {
		return wire.LocalModelImportDiscoverResult{}, &LocalImportError{Code: "LOCAL_PATH_INVALID", Message: "Too many discovery paths."}
	}
	if len(req.Paths) > 0 {
		paths := make([]string, 0, len(req.Paths))
		for _, item := range req.Paths {
			cleaned, err := validateLocalImportPath(item, "paths")
			if err != nil {
				return wire.LocalModelImportDiscoverResult{}, err
			}
			paths = append(paths, cleaned)
		}
		payload["paths"] = paths
	}
	if req.IncludeTier1 != nil {
		payload["include_tier1"] = *req.IncludeTier1
	}
	if req.IncludeSavedRoots != nil {
		payload["include_saved_roots"] = *req.IncludeSavedRoots
	}
	if len(req.Sources) > maxLocalImportSources {
		return wire.LocalModelImportDiscoverResult{}, &LocalImportError{Code: "LOCAL_PATH_INVALID", Message: "Too many discovery sources."}
	}
	if len(req.Sources) > 0 {
		sources := make([]string, 0, len(req.Sources))
		for _, src := range req.Sources {
			trimmed := strings.TrimSpace(src)
			if trimmed == "" || utf8.RuneCountInString(trimmed) > 64 || hasControlBytes(trimmed) {
				return wire.LocalModelImportDiscoverResult{}, &LocalImportError{Code: "LOCAL_PATH_INVALID", Message: "Invalid discovery source filter."}
			}
			sources = append(sources, trimmed)
		}
		payload["sources"] = sources
	}
	if req.MaxDepth != nil {
		if *req.MaxDepth < 1 || *req.MaxDepth > maxLocalImportDepth {
			return wire.LocalModelImportDiscoverResult{}, &LocalImportError{Code: "LOCAL_PATH_INVALID", Message: "max_depth must be between 1 and 10."}
		}
		payload["max_depth"] = *req.MaxDepth
	}

	stdout, err := l.runLocalImportCLI(ctx, "discover", payload, true)
	if err != nil {
		return wire.LocalModelImportDiscoverResult{}, err
	}
	return decodeDiscoverResult(stdout)
}

// ImportLocalModel registers an external local GGUF model zero-copy in
// Standby-First idle state and refreshes the library snapshot so the new row
// appears in My Models and Pi immediately.
func (l *Library) ImportLocalModel(ctx context.Context, req LocalImportRegisterRequest) (wire.LocalModelImportResult, error) {
	primaryPath, err := validateLocalImportPath(req.PrimaryPath, "primary_path")
	if err != nil {
		return wire.LocalModelImportResult{}, err
	}
	mmprojPath, err := validateOptionalLocalImportPath(req.MmprojPath, "mmproj_path")
	if err != nil {
		return wire.LocalModelImportResult{}, err
	}
	payload := map[string]any{
		"primary_path": primaryPath,
	}
	if mmprojPath != "" {
		payload["mmproj_path"] = mmprojPath
	}
	requestedName := strings.TrimSpace(req.DisplayName)
	if requestedName != "" {
		if utf8.RuneCountInString(requestedName) > maxLocalImportDisplayNameRunes || hasControlBytes(requestedName) {
			return wire.LocalModelImportResult{}, &LocalImportError{Code: "LOCAL_PATH_INVALID", Message: "display_name is invalid."}
		}
	}
	safeName, err := safeImportDisplayName(primaryPath, requestedName)
	if err != nil {
		return wire.LocalModelImportResult{}, err
	}
	if safeName != "" {
		payload["display_name"] = safeName
	}
	if tool := strings.TrimSpace(req.SourceTool); tool != "" {
		if utf8.RuneCountInString(tool) > 64 || hasControlBytes(tool) {
			return wire.LocalModelImportResult{}, &LocalImportError{Code: "LOCAL_PATH_INVALID", Message: "source_tool is invalid."}
		}
		payload["source_tool"] = tool
	}
	if label := strings.TrimSpace(req.SourceLabel); label != "" {
		if utf8.RuneCountInString(label) > 120 || hasControlBytes(label) {
			return wire.LocalModelImportResult{}, &LocalImportError{Code: "LOCAL_PATH_INVALID", Message: "source_label is invalid."}
		}
		payload["source_label"] = label
	}

	l.localImportMu.Lock()
	stdout, err := l.runLocalImportCLI(ctx, "import", payload, true)
	l.localImportMu.Unlock()
	if err != nil {
		return wire.LocalModelImportResult{}, err
	}

	var doc struct {
		Schema         string `json:"schema"`
		OK             bool   `json:"ok"`
		ModelID        string `json:"model_id"`
		AlreadyExisted bool   `json:"already_existed"`
	}
	if json.Unmarshal(bytes.TrimSpace(stdout), &doc) != nil || doc.Schema != localImportSchema || !doc.OK || !ValidModelID(doc.ModelID) {
		return wire.LocalModelImportResult{}, &LocalImportError{Code: "LOCAL_IMPORT_FAILED", Message: "localmodels returned an invalid import response."}
	}
	l.Refresh(ctx)
	return wire.LocalModelImportResult{
		ModelID:        doc.ModelID,
		AlreadyExisted: doc.AlreadyExisted,
	}, nil
}

// RelinkLocalModel atomically rebinds an existing locally imported model to
// moved or repaired external weight files while keeping its model_id and Agent
// bindings intact, then refreshes the library snapshot.
func (l *Library) RelinkLocalModel(ctx context.Context, req LocalImportRelinkRequest) (wire.LocalModelRelinkResult, error) {
	modelID := strings.TrimSpace(req.ModelID)
	if !ValidModelID(modelID) {
		return wire.LocalModelRelinkResult{}, &LocalImportError{Code: "MODEL_UNKNOWN", Message: "model_id is invalid."}
	}
	primaryPath, err := validateLocalImportPath(req.PrimaryPath, "primary_path")
	if err != nil {
		return wire.LocalModelRelinkResult{}, err
	}
	mmprojPath, err := validateOptionalLocalImportPath(req.MmprojPath, "mmproj_path")
	if err != nil {
		return wire.LocalModelRelinkResult{}, err
	}
	payload := map[string]any{
		"model_id":     modelID,
		"primary_path": primaryPath,
	}
	if req.ClearMmproj {
		payload["clear_mmproj"] = true
	} else if mmprojPath != "" {
		payload["mmproj_path"] = mmprojPath
	}

	l.localImportMu.Lock()
	stdout, err := l.runLocalImportCLI(ctx, "relink", payload, true)
	l.localImportMu.Unlock()
	if err != nil {
		return wire.LocalModelRelinkResult{}, err
	}

	var doc struct {
		Schema  string `json:"schema"`
		OK      bool   `json:"ok"`
		ModelID string `json:"model_id"`
	}
	if json.Unmarshal(bytes.TrimSpace(stdout), &doc) != nil || doc.Schema != localRelinkSchema || !doc.OK || !ValidModelID(doc.ModelID) {
		return wire.LocalModelRelinkResult{}, &LocalImportError{Code: "LOCAL_IMPORT_FAILED", Message: "localmodels returned an invalid relink response."}
	}
	l.Refresh(ctx)
	return wire.LocalModelRelinkResult{ModelID: doc.ModelID}, nil
}

// ManageLocalScanRoots lists, adds, or removes persistent custom local-model
// scan directories on this Computer.
func (l *Library) ManageLocalScanRoots(ctx context.Context, op string, rawPath string) (wire.LocalModelScanRootsResult, error) {
	cleanOp := strings.ToLower(strings.TrimSpace(op))
	if cleanOp != "list" && cleanOp != "add" && cleanOp != "remove" {
		return wire.LocalModelScanRootsResult{}, &LocalImportError{Code: "LOCAL_PATH_INVALID", Message: "Unsupported roots operation."}
	}
	payload := map[string]any{"op": cleanOp}
	if cleanOp == "add" || cleanOp == "remove" {
		cleaned, err := validateLocalImportPath(rawPath, "path")
		if err != nil {
			return wire.LocalModelScanRootsResult{}, err
		}
		payload["path"] = cleaned
	}

	if cleanOp != "list" {
		l.localImportMu.Lock()
		defer l.localImportMu.Unlock()
	}
	stdout, err := l.runLocalImportCLI(ctx, "roots", payload, false)
	if err != nil {
		return wire.LocalModelScanRootsResult{}, err
	}
	return decodeScanRootsResult(stdout)
}

// baseStemOfLocalImportPath extracts the filename stem used by localmodels'
// QuantVariant.model_id (basename minus .gguf and optional split shard suffix).
func baseStemOfLocalImportPath(rawPath string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(rawPath), `/\`)
	if idx := strings.LastIndexAny(trimmed, `/\`); idx >= 0 {
		trimmed = trimmed[idx+1:]
	}
	if len(trimmed) >= 5 && strings.EqualFold(trimmed[len(trimmed)-5:], ".gguf") {
		trimmed = trimmed[:len(trimmed)-5]
	}
	trimmed = localImportSplitSuffixRe.ReplaceAllString(trimmed, "")
	return strings.TrimSpace(trimmed)
}

// safeImportDisplayName guarantees that the resulting localmodels direct-Pi
// selector (`localmodels-lib-<slug(model_id)>/<model_alias>`) stays within the
// wire-contract 200 UTF-8 byte pi_model ceiling even for long Hugging Face
// repos or multi-byte filenames. When the filename stem itself leaves no room
// under the 200-byte ceiling, it refuses explicitly with LOCAL_PATH_INVALID
// instead of registering a row that status validation would drop.
func safeImportDisplayName(primaryPath, requestedName string) (string, error) {
	const (
		piPrefixAndSlash = len("localmodels-lib-") + 1 // 17 bytes
		// Reserve room for "local-" (6), optional collision "-xxxxxx" (7),
		// ":" (1), and quant label (up to 20, e.g. GSQ-RCO-IQ3_S / UD-Q4_K_XL).
		modelIDOverhead      = 34
		maxNormalBudgetBytes = 72
	)
	stem := baseStemOfLocalImportPath(primaryPath)
	isSha256 := strings.HasPrefix(strings.ToLower(stem), "sha256-")

	var budgetBytes int
	if isSha256 {
		// Ollama sha256 blobs use catalog_id-quant as their alias, so pi_model
		// embeds model_id twice: 17 + 2*len(model_id) <= 200 => model_id <= 91.
		budgetBytes = (maxPiModelBytes-piPrefixAndSlash)/2 - modelIDOverhead
	} else {
		// checkModel validates len(model.PiModel) <= 200 in UTF-8 bytes.
		aliasBytes := len(stem)
		budgetBytes = (maxPiModelBytes - piPrefixAndSlash - aliasBytes) - modelIDOverhead
		if budgetBytes < 1 {
			return "", &LocalImportError{
				Code:    "LOCAL_PATH_INVALID",
				Message: "Model filename is too long for the local model identifier limit. Rename the file to a shorter name and try again.",
			}
		}
		if budgetBytes > maxNormalBudgetBytes {
			budgetBytes = maxNormalBudgetBytes
		}
	}

	if requestedName != "" {
		if len(requestedName) <= budgetBytes {
			return requestedName, nil
		}
		return clampDisplayNameForPiModel(requestedName, budgetBytes), nil
	}
	// When no explicit display_name was given, only override if the derived
	// filename stem itself would exceed the safe pi_model UTF-8 byte budget.
	if !isSha256 && len(stem) > budgetBytes {
		return clampDisplayNameForPiModel(stem, budgetBytes), nil
	}
	return "", nil
}

func truncateUTF8Bytes(value string, maxBytes int) string {
	if maxBytes <= 0 || value == "" {
		return ""
	}
	if len(value) <= maxBytes {
		return value
	}
	cut := 0
	for i := range value {
		if i > maxBytes {
			break
		}
		cut = i
	}
	return value[:cut]
}

func clampDisplayNameForPiModel(name string, budgetBytes int) string {
	trimmed := strings.TrimSpace(name)
	if len(trimmed) <= budgetBytes {
		return trimmed
	}
	sum := sha256.Sum256([]byte(trimmed))
	digest := hex.EncodeToString(sum[:])[:6]
	if budgetBytes <= len(digest)+2 {
		return digest[:min(len(digest), max(1, budgetBytes))]
	}
	prefixBytes := budgetBytes - len(digest) - 1
	prefix := strings.TrimRight(truncateUTF8Bytes(trimmed, prefixBytes), " -._/")
	if prefix == "" {
		return digest
	}
	return prefix + "-" + digest
}
