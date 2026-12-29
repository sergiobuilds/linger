package agentregistry

import "testing"

func TestMatchesModelSourceSwitchScopeIncludesLegacyByokAgents(t *testing.T) {
	tests := []struct {
		name            string
		onlyRuntimeType string
		runtimeType     string
		runtimeModel    string
		want            bool
	}{
		{"unscoped matches any runtime", "", "codex", "gpt-5.4", true},
		{"pi scope matches pi agent", "pi", "pi", "localmodels-lib-qwen/Qwen", true},
		{"pi scope skips codex subscription", "pi", "codex", "gpt-5.4", false},
		{"pi scope skips claude subscription", "pi", "claude", "claude-sonnet-4-6", false},
		{"pi scope includes legacy claude BYOK sentinel", "pi", "claude", "localmodels-byok", true},
		{"pi scope includes legacy codex BYOK sentinel", "pi", "codex", "localmodels-byok", true},
		{"pi scope includes legacy slash BYOK sentinel", "pi", "claude", "localmodels/localmodels-byok", true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := matchesModelSourceSwitchScope(tc.onlyRuntimeType, tc.runtimeType, tc.runtimeModel); got != tc.want {
				t.Fatalf("matchesModelSourceSwitchScope(%q, %q, %q) = %v, want %v",
					tc.onlyRuntimeType, tc.runtimeType, tc.runtimeModel, got, tc.want)
			}
		})
	}
}

func TestMatchesLocalModelTarget(t *testing.T) {
	target := "localmodels-lib-qwen3-4b/Qwen3-4B"
	tests := []struct {
		name          string
		runtimeType   string
		runtimeModel  string
		includeLegacy bool
		want          bool
	}{
		{"direct pi exact match", "pi", target, false, true},
		{"legacy localmodels-library prefix matches direct target", "pi", "localmodels-library/" + target, false, true},
		{"legacy sentinel matches when enabled", "pi", "localmodels/localmodels-agent", true, true},
		{"legacy sentinel skipped when disabled", "pi", "localmodels/localmodels-agent", false, false},
		{"different pi model skipped", "pi", "localmodels-lib-other/Other", true, false},
		{"non-pi runtime skipped", "codex", target, true, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := matchesLocalModelTarget(tc.runtimeType, tc.runtimeModel, target, tc.includeLegacy); got != tc.want {
				t.Fatalf("matchesLocalModelTarget(%q, %q, %q, %v) = %v, want %v",
					tc.runtimeType, tc.runtimeModel, target, tc.includeLegacy, got, tc.want)
			}
		})
	}
}

func TestPlanComputerRuntimeSwitchForAgentSeparatesWorkChecksFromBindingPreservation(t *testing.T) {
	multiModels := []string{"localmodels-byok/openai/gpt-5", "localmodels-byok/anthropic/claude-sonnet-4-5"}

	t.Run("endpoint rotation with force_terminate terminates active work before keeping binding", func(t *testing.T) {
		input := ComputerRuntimeSwitch{
			RuntimeType:    "pi",
			Model:          multiModels[0],
			PreserveModels: multiModels,
			TerminateWork:  true,
		}
		plan := planComputerRuntimeSwitchForAgent(input, "pi", multiModels[1], "medium")
		if !plan.terminateWork || !plan.checkActiveWork || !plan.keepBinding {
			t.Fatalf("plan = %+v, want terminateWork=true checkActiveWork=true keepBinding=true", plan)
		}
	})

	t.Run("endpoint rotation without force_terminate still checks mid-apply active runs", func(t *testing.T) {
		input := ComputerRuntimeSwitch{
			RuntimeType:    "pi",
			Model:          multiModels[0],
			PreserveModels: multiModels,
			TerminateWork:  false,
		}
		plan := planComputerRuntimeSwitchForAgent(input, "pi", multiModels[1], "medium")
		if plan.terminateWork || !plan.checkActiveWork || !plan.keepBinding {
			t.Fatalf("plan = %+v, want terminateWork=false checkActiveWork=true keepBinding=true", plan)
		}
	})

	t.Run("unchanged endpoint shrinking to one model skips active work checks for kept model only", func(t *testing.T) {
		input := ComputerRuntimeSwitch{
			RuntimeType:          "pi",
			Model:                multiModels[0],
			ReasoningEffort:      "high",
			SkipActiveWorkModels: []string{multiModels[0]},
			TerminateWork:        true,
		}
		keptPlan := planComputerRuntimeSwitchForAgent(input, "pi", multiModels[0], "low")
		if keptPlan.terminateWork || keptPlan.checkActiveWork || !keptPlan.keepBinding {
			t.Fatalf("kept model plan = %+v, want terminateWork=false checkActiveWork=false keepBinding=true", keptPlan)
		}
		removedPlan := planComputerRuntimeSwitchForAgent(input, "pi", multiModels[1], "low")
		if !removedPlan.terminateWork || !removedPlan.checkActiveWork || removedPlan.keepBinding {
			t.Fatalf("removed model plan = %+v, want terminateWork=true checkActiveWork=true keepBinding=false", removedPlan)
		}
	})
}
