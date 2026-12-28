package localtools

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
)

func TestManagerComputerUseAppTrackingAndStopControls(t *testing.T) {
	m, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	var cancelledA, cancelledB atomic.Bool
	opA := &operation{manager: m, cancel: func() { cancelledA.Store(true) }}
	opB := &operation{manager: m, cancel: func() { cancelledB.Store(true) }}

	m.recordComputerUseWindow(opA, 101, "com.apple.Notes", "Notes", 20)
	m.recordComputerUseWindow(opA, 101, "com.apple.Notes", "Notes", 10)
	m.recordComputerUseWindow(opB, 202, "com.apple.Safari", "Safari", 30)

	apps := m.ActiveComputerUseApps()
	if len(apps) != 2 {
		t.Fatalf("active apps = %+v, want 2", apps)
	}
	if apps[0].BundleID != "com.apple.Notes" || apps[0].AppName != "Notes" || apps[0].PID != 101 || !slices.Equal(apps[0].WindowIDs, []uint32{10, 20}) {
		t.Fatalf("apps[0] = %+v", apps[0])
	}
	if apps[1].BundleID != "com.apple.Safari" || apps[1].AppName != "Safari" || apps[1].PID != 202 || !slices.Equal(apps[1].WindowIDs, []uint32{30}) {
		t.Fatalf("apps[1] = %+v", apps[1])
	}

	m.StopComputerUseApp("com.apple.Notes", 101)
	if !cancelledA.Load() {
		t.Fatal("opA targeting Notes was not cancelled")
	}
	if cancelledB.Load() {
		t.Fatal("opB targeting Safari was unexpectedly cancelled")
	}
	apps = m.ActiveComputerUseApps()
	if len(apps) != 1 || apps[0].BundleID != "com.apple.Safari" {
		t.Fatalf("remaining apps = %+v, want Safari only", apps)
	}

	m.StopAllComputerUse()
	if !cancelledB.Load() {
		t.Fatal("opB was not cancelled by StopAllComputerUse")
	}
	if apps := m.ActiveComputerUseApps(); len(apps) != 0 {
		t.Fatalf("active apps after stop all = %+v, want empty", apps)
	}
}

func TestCuaCursorThemeDirDetection(t *testing.T) {
	root := t.TempDir()
	cuaBinary := filepath.Join(root, "cua-driver")
	if got := cuaCursorThemeDir(cuaBinary); got != "" {
		t.Fatalf("expected empty dir when theme missing, got %q", got)
	}
	themeDir := filepath.Join(root, "cursor-themes")
	if err := os.MkdirAll(themeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(themeDir, lingerCursorThemeFile), []byte("CUATHEM3"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := cuaCursorThemeDir(cuaBinary); got != themeDir {
		t.Fatalf("cuaCursorThemeDir = %q, want %q", got, themeDir)
	}
}

func TestManagerBrowserUseTrackingAndStopAllComputerUse(t *testing.T) {
	m, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	var cancelledBrowser atomic.Bool
	opBrowser := &operation{manager: m, cancel: func() { cancelledBrowser.Store(true) }}

	if got := m.ActiveBrowserUseCount(); got != 0 {
		t.Fatalf("initial ActiveBrowserUseCount = %d, want 0", got)
	}
	m.recordBrowserUseStart(opBrowser)
	m.recordBrowserUseStart(opBrowser)
	if got := m.ActiveBrowserUseCount(); got != 1 {
		t.Fatalf("dedup ActiveBrowserUseCount = %d, want 1", got)
	}
	m.recordBrowserUseEnd(opBrowser)
	if got := m.ActiveBrowserUseCount(); got != 1 {
		t.Fatalf("refcounted ActiveBrowserUseCount = %d, want 1", got)
	}

	m.StopAllComputerUse()
	if !cancelledBrowser.Load() {
		t.Fatal("active Browser-Use operation was not cancelled by StopAllComputerUse")
	}
	if got := m.ActiveBrowserUseCount(); got != 0 {
		t.Fatalf("ActiveBrowserUseCount after StopAllComputerUse = %d, want 0", got)
	}

	// Task Operations (!live) retain browser registration across inter-step LLM
	// gaps even if CUA session closes, until op.close() or StopAllComputerUse().
	var cancelledTask atomic.Bool
	opTask := &operation{manager: m, cancel: func() { cancelledTask.Store(true) }}
	m.recordBrowserUseOperation(opTask)
	m.clearComputerUseOperation(opTask)
	if got := m.ActiveBrowserUseCount(); got != 1 {
		t.Fatalf("task Operation lost browser tracking on clearComputerUseOperation: got %d, want 1", got)
	}
	m.StopAllComputerUse()
	if !cancelledTask.Load() {
		t.Fatal("task Browser-Use operation was not cancelled during inter-step gap by StopAllComputerUse")
	}
	if got := m.ActiveBrowserUseCount(); got != 0 {
		t.Fatalf("ActiveBrowserUseCount after task StopAllComputerUse = %d, want 0", got)
	}

	// op.close() path calls clearBrowserUseOperation cleanly.
	m.recordBrowserUseOperation(opTask)
	m.clearBrowserUseOperation(opTask)
	if got := m.ActiveBrowserUseCount(); got != 0 {
		t.Fatalf("ActiveBrowserUseCount after clearBrowserUseOperation = %d, want 0", got)
	}

	// Already-canceled operations must not be re-inserted into browserUseOps.
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	opCanceled := &operation{manager: m, ctx: canceledCtx}
	if m.recordBrowserUseOperation(opCanceled) {
		t.Fatal("recordBrowserUseOperation accepted a canceled operation")
	}
	if m.recordBrowserUseStart(opCanceled) {
		t.Fatal("recordBrowserUseStart accepted a canceled operation")
	}
	if got := m.ActiveBrowserUseCount(); got != 0 {
		t.Fatalf("ActiveBrowserUseCount leaked canceled op: got %d, want 0", got)
	}

	// Early-refused nativeBrowserCall (e.g. takeoverStopped) must not leak
	// into browserUseOps.
	opRefused := &operation{
		manager:         m,
		ctx:             context.Background(),
		takeoverStopped: true,
	}
	if _, err := opRefused.nativeBrowserCall(context.Background(), "browser_snapshot", json.RawMessage(`{}`)); err == nil {
		t.Fatal("expected takeoverStopped refusal")
	}
	if got := m.ActiveBrowserUseCount(); got != 0 {
		t.Fatalf("ActiveBrowserUseCount leaked early-refused browser call: got %d, want 0", got)
	}

	// Re-insertion racing between StopAllComputerUse's initial clear and
	// op.cancel() must still be purged before StopAllComputerUse returns.
	raceCtx, raceCancel := context.WithCancel(context.Background())
	var opRace *operation
	opRace = &operation{
		manager: m,
		ctx:     raceCtx,
		cancel: func() {
			// Simulate concurrent nativeBrowserCall registering right before cancel.
			m.recordBrowserUseOperation(opRace)
			raceCancel()
		},
	}
	m.recordBrowserUseOperation(opRace)
	m.StopAllComputerUse()
	if got := m.ActiveBrowserUseCount(); got != 0 {
		t.Fatalf("StopAllComputerUse leaked mid-cancel re-insertion: got %d, want 0", got)
	}
}
