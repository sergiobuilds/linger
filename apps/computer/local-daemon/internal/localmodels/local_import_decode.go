package localmodels

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

var (
	localImportMemoryStatus = []string{"comfortable", "tight", "exceeds", "unknown"}
	localImportMemoryBasis  = []string{"gguf_header", "rough_1.2x_plus_0.8gb"}
	localImportUnimportable = []string{
		"incomplete_shards",
		"extensionless_split_unsupported",
		"lora_adapter",
		"mmproj_only",
		"invalid_gguf",
		"cloud_placeholder",
		"permission_denied",
	}
	localImportMissingReasons = []string{
		"not_found",
		"size_changed",
		"invalid_gguf",
		"fingerprint_changed",
		"cloud_placeholder",
	}
)

func decodeDiscoverResult(stdout []byte) (wire.LocalModelImportDiscoverResult, error) {
	var raw struct {
		Schema           string `json:"schema"`
		OK               bool   `json:"ok"`
		Mode             string `json:"mode"`
		ScannedAt        string `json:"scanned_at"`
		Truncated        bool   `json:"truncated"`
		TruncationReason string `json:"truncation_reason"`
		Host             struct {
			Platform             string  `json:"platform"`
			Arch                 string  `json:"arch"`
			TargetPool           string  `json:"target_pool"`
			PoolTotalBytes       float64 `json:"pool_total_bytes"`
			PoolSoftBudgetBytes  float64 `json:"pool_soft_budget_bytes"`
			PoolHardCeilingBytes float64 `json:"pool_hard_ceiling_bytes"`
			GpuSupported         bool    `json:"gpu_supported"`
		} `json:"host"`
		Sources []struct {
			Kind           string   `json:"kind"`
			Label          string   `json:"label"`
			Roots          []string `json:"roots"`
			Found          bool     `json:"found"`
			CandidateCount float64  `json:"candidate_count"`
		} `json:"sources"`
		Candidates []struct {
			CandidateID    string   `json:"candidate_id"`
			SourceKind     string   `json:"source_kind"`
			SourceLabel    string   `json:"source_label"`
			DisplayName    string   `json:"display_name"`
			SuggestedID    string   `json:"suggested_model_id"`
			PrimaryPath    string   `json:"primary_path"`
			CanonicalPath  string   `json:"canonical_path"`
			AlternatePaths []string `json:"alternate_paths"`
			Files          []struct {
				Path      string  `json:"path"`
				SizeBytes float64 `json:"size_bytes"`
				Role      string  `json:"role"`
			} `json:"files"`
			Sharded          bool     `json:"sharded"`
			ShardCount       float64  `json:"shard_count"`
			MissingShards    []string `json:"missing_shards"`
			MmprojPath       string   `json:"mmproj_path"`
			MmprojBytes      float64  `json:"mmproj_bytes"`
			MmprojCandidates []struct {
				Path        string  `json:"path"`
				SizeBytes   float64 `json:"size_bytes"`
				Recommended bool    `json:"recommended"`
			} `json:"mmproj_candidates"`
			WeightsBytes float64 `json:"weights_bytes"`
			Quant        string  `json:"quant"`
			GgufMeta     *struct {
				Architecture    string   `json:"architecture"`
				NCtxTrain       float64  `json:"n_ctx_train"`
				NLayer          float64  `json:"n_layer"`
				Moe             bool     `json:"moe"`
				HasChatTemplate *bool    `json:"has_chat_template"`
				FileType        *float64 `json:"file_type"`
			} `json:"gguf_meta"`
			EstimatedMemoryBytes float64 `json:"estimated_memory_bytes"`
			MemoryEstimateBasis  string  `json:"memory_estimate_basis"`
			MemoryStatus         string  `json:"memory_status"`
			Importable           bool    `json:"importable"`
			UnimportableReason   string  `json:"unimportable_reason"`
			AlreadyManaged       bool    `json:"already_managed"`
			ManagedModelID       string  `json:"managed_model_id"`
		} `json:"candidates"`
		Warnings []struct {
			Code   string `json:"code"`
			Path   string `json:"path"`
			Detail string `json:"detail"`
		} `json:"warnings"`
	}
	if json.Unmarshal(bytes.TrimSpace(stdout), &raw) != nil || raw.Schema != localImportDiscoverSchema || !raw.OK {
		return wire.LocalModelImportDiscoverResult{}, &LocalImportError{Code: "LOCAL_IMPORT_FAILED", Message: "localmodels returned an invalid discovery response."}
	}
	mode := strings.TrimSpace(raw.Mode)
	if !slices.Contains(localImportDiscoverModes, mode) {
		mode = "auto"
	}
	scannedAt := clip(strings.TrimSpace(raw.ScannedAt), 64)
	if scannedAt == "" {
		scannedAt = "1970-01-01T00:00:00Z"
	}
	plat := clip(strings.TrimSpace(raw.Host.Platform), 32)
	if plat == "" {
		plat = "unknown"
	}
	arch := clip(strings.TrimSpace(raw.Host.Arch), 32)
	if arch == "" {
		arch = "x86_64"
	}
	sources := make([]wire.LocalModelDiscoverSource, 0, min(len(raw.Sources), 32))
	for _, src := range raw.Sources {
		if len(sources) >= 32 {
			break
		}
		kind := clip(strings.TrimSpace(src.Kind), 64)
		label := clip(strings.TrimSpace(src.Label), 120)
		if kind == "" || label == "" {
			continue
		}
		roots := make([]string, 0, min(len(src.Roots), 32))
		for _, r := range src.Roots {
			if len(roots) >= 32 {
				break
			}
			if trimmed := clip(strings.TrimSpace(r), maxLocalImportPathRunes); trimmed != "" {
				roots = append(roots, trimmed)
			}
		}
		sources = append(sources, wire.LocalModelDiscoverSource{
			Kind:           kind,
			Label:          label,
			Roots:          roots,
			Found:          src.Found,
			CandidateCount: bytesValue(src.CandidateCount),
		})
	}
	candidates := make([]wire.LocalModelDiscoverCandidate, 0, min(len(raw.Candidates), 512))
	for _, cand := range raw.Candidates {
		if len(candidates) >= 512 {
			break
		}
		cid := clip(strings.TrimSpace(cand.CandidateID), 64)
		primary := clip(strings.TrimSpace(cand.PrimaryPath), maxLocalImportPathRunes)
		if cid == "" || primary == "" {
			continue
		}
		canonical := clip(strings.TrimSpace(cand.CanonicalPath), maxLocalImportPathRunes)
		if canonical == "" {
			canonical = primary
		}
		sourceKind := clip(strings.TrimSpace(cand.SourceKind), 64)
		if sourceKind == "" {
			sourceKind = "single_file"
		}
		sourceLabel := clip(strings.TrimSpace(cand.SourceLabel), 120)
		if sourceLabel == "" {
			sourceLabel = sourceKind
		}
		displayName := clip(strings.TrimSpace(cand.DisplayName), maxLocalImportDisplayNameRunes)
		if displayName == "" {
			displayName = cid
		}
		suggestedID := clip(strings.TrimSpace(cand.SuggestedID), 160)
		if suggestedID == "" {
			suggestedID = cid
		}
		quant := clip(strings.TrimSpace(cand.Quant), 64)
		if quant == "" {
			quant = "GGUF"
		}
		altPaths := make([]string, 0, min(len(cand.AlternatePaths), 64))
		for _, p := range cand.AlternatePaths {
			if len(altPaths) >= 64 {
				break
			}
			if trimmed := clip(strings.TrimSpace(p), maxLocalImportPathRunes); trimmed != "" {
				altPaths = append(altPaths, trimmed)
			}
		}
		files := make([]wire.LocalModelDiscoverFile, 0, min(len(cand.Files), 256))
		for _, f := range cand.Files {
			if len(files) >= 256 {
				break
			}
			fp := clip(strings.TrimSpace(f.Path), maxLocalImportPathRunes)
			if fp == "" {
				continue
			}
			role := strings.TrimSpace(f.Role)
			if role != "weights" && role != "mmproj" {
				role = "weights"
			}
			files = append(files, wire.LocalModelDiscoverFile{
				Path:      fp,
				SizeBytes: bytesValue(f.SizeBytes),
				Role:      role,
			})
		}
		missingShards := make([]string, 0, min(len(cand.MissingShards), 64))
		for _, ms := range cand.MissingShards {
			if len(missingShards) >= 64 {
				break
			}
			if trimmed := clip(strings.TrimSpace(ms), maxLocalImportPathRunes); trimmed != "" {
				missingShards = append(missingShards, trimmed)
			}
		}
		mmCandidates := make([]wire.LocalModelDiscoverMmprojCandidate, 0, min(len(cand.MmprojCandidates), 32))
		for _, mc := range cand.MmprojCandidates {
			if len(mmCandidates) >= 32 {
				break
			}
			mp := clip(strings.TrimSpace(mc.Path), maxLocalImportPathRunes)
			if mp == "" {
				continue
			}
			mmCandidates = append(mmCandidates, wire.LocalModelDiscoverMmprojCandidate{
				Path:        mp,
				SizeBytes:   bytesValue(mc.SizeBytes),
				Recommended: mc.Recommended,
			})
		}
		shardCount := bytesValue(cand.ShardCount)
		if shardCount < 1 {
			shardCount = 1
		} else if shardCount > 1000 {
			shardCount = 1000
		}
		basis := strings.TrimSpace(cand.MemoryEstimateBasis)
		if !slices.Contains(localImportMemoryBasis, basis) {
			basis = "rough_1.2x_plus_0.8gb"
		}
		memStatus := strings.TrimSpace(cand.MemoryStatus)
		if !slices.Contains(localImportMemoryStatus, memStatus) {
			memStatus = "unknown"
		}
		reason := strings.TrimSpace(cand.UnimportableReason)
		if reason != "" && !slices.Contains(localImportUnimportable, reason) {
			reason = "invalid_gguf"
		}
		managedID := strings.TrimSpace(cand.ManagedModelID)
		if managedID != "" && !ValidModelID(managedID) {
			managedID = ""
		}
		var ggufMeta *wire.LocalModelDiscoverGgufMeta
		if cand.GgufMeta != nil {
			ggufMeta = &wire.LocalModelDiscoverGgufMeta{
				Architecture:    clip(strings.TrimSpace(cand.GgufMeta.Architecture), 120),
				NCtxTrain:       bytesValue(cand.GgufMeta.NCtxTrain),
				NLayer:          bytesValue(cand.GgufMeta.NLayer),
				Moe:             cand.GgufMeta.Moe,
				HasChatTemplate: cand.GgufMeta.HasChatTemplate,
				FileType:        signedCounter(cand.GgufMeta.FileType),
			}
		}
		candidates = append(candidates, wire.LocalModelDiscoverCandidate{
			CandidateID:          cid,
			SourceKind:           sourceKind,
			SourceLabel:          sourceLabel,
			DisplayName:          displayName,
			SuggestedModelID:     suggestedID,
			PrimaryPath:          primary,
			CanonicalPath:        canonical,
			AlternatePaths:       altPaths,
			Files:                files,
			Sharded:              cand.Sharded,
			ShardCount:           shardCount,
			MissingShards:        missingShards,
			MmprojPath:           clip(strings.TrimSpace(cand.MmprojPath), maxLocalImportPathRunes),
			MmprojBytes:          bytesValue(cand.MmprojBytes),
			MmprojCandidates:     mmCandidates,
			WeightsBytes:         bytesValue(cand.WeightsBytes),
			Quant:                quant,
			GgufMeta:             ggufMeta,
			EstimatedMemoryBytes: bytesValue(cand.EstimatedMemoryBytes),
			MemoryEstimateBasis:  basis,
			MemoryStatus:         memStatus,
			Importable:           cand.Importable,
			UnimportableReason:   reason,
			AlreadyManaged:       cand.AlreadyManaged,
			ManagedModelID:       managedID,
		})
	}
	warnings := make([]wire.LocalModelDiscoverWarning, 0, min(len(raw.Warnings), 128))
	for _, w := range raw.Warnings {
		if len(warnings) >= 128 {
			break
		}
		code := clip(strings.TrimSpace(w.Code), 64)
		if code == "" {
			continue
		}
		warnings = append(warnings, wire.LocalModelDiscoverWarning{
			Code:   code,
			Path:   clip(strings.TrimSpace(w.Path), maxLocalImportPathRunes),
			Detail: clip(strings.TrimSpace(redact.Text(w.Detail)), 1000),
		})
	}
	return wire.LocalModelImportDiscoverResult{
		Mode:             mode,
		ScannedAt:        scannedAt,
		Truncated:        raw.Truncated,
		TruncationReason: clip(strings.TrimSpace(raw.TruncationReason), 200),
		Host: wire.LocalModelDiscoverHost{
			Platform:             plat,
			Arch:                 arch,
			TargetPool:           clip(strings.TrimSpace(raw.Host.TargetPool), 64),
			PoolTotalBytes:       bytesValue(raw.Host.PoolTotalBytes),
			PoolSoftBudgetBytes:  bytesValue(raw.Host.PoolSoftBudgetBytes),
			PoolHardCeilingBytes: bytesValue(raw.Host.PoolHardCeilingBytes),
			GpuSupported:         raw.Host.GpuSupported,
		},
		Sources:    sources,
		Candidates: candidates,
		Warnings:   warnings,
	}, nil
}

func decodeScanRootsResult(stdout []byte) (wire.LocalModelScanRootsResult, error) {
	var raw struct {
		Schema         string  `json:"schema"`
		OK             bool    `json:"ok"`
		MaxRoots       float64 `json:"max_roots"`
		AlreadyPresent *bool   `json:"already_present"`
		WasRemoved     *bool   `json:"was_removed"`
		Added          *struct {
			Path         string `json:"path"`
			CanonicalKey string `json:"canonical_key"`
			AddedAt      string `json:"added_at"`
			Exists       bool   `json:"exists"`
		} `json:"added"`
		Roots []struct {
			Path         string `json:"path"`
			CanonicalKey string `json:"canonical_key"`
			AddedAt      string `json:"added_at"`
			Exists       bool   `json:"exists"`
		} `json:"roots"`
	}
	if json.Unmarshal(bytes.TrimSpace(stdout), &raw) != nil || raw.Schema != localRootsSchema || !raw.OK {
		return wire.LocalModelScanRootsResult{}, &LocalImportError{Code: "LOCAL_IMPORT_FAILED", Message: "localmodels returned an invalid scan roots response."}
	}
	maxRoots := bytesValue(raw.MaxRoots)
	if maxRoots < 1 {
		maxRoots = 16
	} else if maxRoots > 64 {
		maxRoots = 64
	}
	roots := make([]wire.LocalModelScanRootItem, 0, min(len(raw.Roots), 64))
	for _, r := range raw.Roots {
		if len(roots) >= 64 {
			break
		}
		p := clip(strings.TrimSpace(r.Path), maxLocalImportPathRunes)
		if p == "" {
			continue
		}
		key := clip(strings.TrimSpace(r.CanonicalKey), maxLocalImportPathRunes)
		if key == "" {
			key = p
		}
		roots = append(roots, wire.LocalModelScanRootItem{
			Path:         p,
			CanonicalKey: key,
			AddedAt:      clip(strings.TrimSpace(r.AddedAt), 64),
			Exists:       r.Exists,
		})
	}
	var added *wire.LocalModelScanRootItem
	if raw.Added != nil {
		if p := clip(strings.TrimSpace(raw.Added.Path), maxLocalImportPathRunes); p != "" {
			key := clip(strings.TrimSpace(raw.Added.CanonicalKey), maxLocalImportPathRunes)
			if key == "" {
				key = p
			}
			added = &wire.LocalModelScanRootItem{
				Path:         p,
				CanonicalKey: key,
				AddedAt:      clip(strings.TrimSpace(raw.Added.AddedAt), 64),
				Exists:       raw.Added.Exists,
			}
		}
	}
	return wire.LocalModelScanRootsResult{
		MaxRoots:       maxRoots,
		Roots:          roots,
		Added:          added,
		AlreadyPresent: raw.AlreadyPresent,
		WasRemoved:     raw.WasRemoved,
	}, nil
}

func sanitizeLocalImport(raw json.RawMessage, state string) *wire.LocalModelLocalImport {
	if state == "absent" || len(raw) == 0 {
		return nil
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	var parsed struct {
		SourceTool       string   `json:"source_tool"`
		SourceLabel      string   `json:"source_label"`
		ReferenceMode    string   `json:"reference_mode"`
		PrimaryPath      string   `json:"primary_path"`
		ShardCount       float64  `json:"shard_count"`
		MmprojPath       string   `json:"mmproj_path"`
		MmprojBytes      *float64 `json:"mmproj_bytes"`
		StandbyOnRestart *bool    `json:"standby_on_restart"`
		Missing          bool     `json:"missing"`
		MissingReason    string   `json:"missing_reason"`
		ImportedAt       string   `json:"imported_at"`
	}
	if json.Unmarshal(trimmed, &parsed) != nil {
		return nil
	}
	sourceTool := clip(strings.TrimSpace(parsed.SourceTool), 64)
	if sourceTool == "" {
		sourceTool = "single_file"
	}
	sourceLabel := clip(strings.TrimSpace(parsed.SourceLabel), 120)
	if sourceLabel == "" {
		sourceLabel = sourceTool
	}
	refMode := strings.TrimSpace(parsed.ReferenceMode)
	if refMode != "external_readonly" {
		refMode = "external_readonly"
	}
	shardCount := bytesValue(parsed.ShardCount)
	if shardCount < 1 {
		shardCount = 1
	} else if shardCount > 1000 {
		shardCount = 1000
	}
	standby := true
	if parsed.StandbyOnRestart != nil {
		standby = *parsed.StandbyOnRestart
	}
	missingReason := strings.TrimSpace(parsed.MissingReason)
	if !parsed.Missing || !slices.Contains(localImportMissingReasons, missingReason) {
		missingReason = ""
	}
	out := &wire.LocalModelLocalImport{
		SourceTool:       sourceTool,
		SourceLabel:      sourceLabel,
		ReferenceMode:    refMode,
		PrimaryPath:      clip(strings.TrimSpace(parsed.PrimaryPath), maxLocalImportPathRunes),
		ShardCount:       shardCount,
		MmprojPath:       clip(strings.TrimSpace(parsed.MmprojPath), maxLocalImportPathRunes),
		MmprojBytes:      counter(parsed.MmprojBytes),
		StandbyOnRestart: standby,
		Missing:          parsed.Missing,
		MissingReason:    missingReason,
		ImportedAt:       clip(strings.TrimSpace(parsed.ImportedAt), 64),
	}
	return out
}
