package reminder

import (
	"errors"
	"testing"
	"time"
)

func TestTrackingCalendarWindows(t *testing.T) {
	words := "next week"
	fields := TrackingFields{Kind: "todo", Content: "Send pricing", DueText: &words, SourceRef: "message:one", SourceDate: "2026-03-01", SourceTimezone: "America/New_York"}
	for _, tc := range []struct{ start, end, period, label string }{
		{"2026-03-08", "2026-03-08", "day", "2026-03-08"},
		{"2026-11-01", "2026-11-01", "morning", "2026-11-01 morning"},
		{"2026-12-22", "2026-12-22", "afternoon", "2026-12-22 afternoon"},
		{"2026-12-22", "2026-12-22", "evening", "2026-12-22 evening"},
		{"2026-12-28", "2027-01-03", "day", "2026-12-28 to 2027-01-03"},
	} {
		fields.DueWindow = &DueWindow{StartDate: tc.start, EndDate: tc.end, Period: tc.period}
		if err := validateTrackingFields(fields); err != nil || fields.DueWindow.String() != tc.label {
			t.Fatalf("window %v: %v", tc, err)
		}
	}
}

func TestTrackingRejectsConflictingOrInvalidWindows(t *testing.T) {
	words := "next week"
	exact := time.Date(2026, 10, 25, 14, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		start, end, period string
		text               *string
		due                *time.Time
	}{
		{"2026-02-29", "2026-03-01", "day", &words, nil},
		{"2026-10-26", "2026-10-25", "day", &words, nil},
		{"2026-10-25", "2026-10-26", "afternoon", &words, nil},
		{"2026-10-25", "2026-10-25", "unknown", &words, nil},
		{"2026-10-25", "2026-10-25", "day", nil, nil},
		{"2026-10-25", "2026-10-25", "day", &words, &exact},
	} {
		fields := TrackingFields{Kind: "todo", Content: "Submit the report", SourceRef: "message:one", SourceDate: "2026-10-17", SourceTimezone: "UTC", DueText: tc.text, DueAt: tc.due, DueWindow: &DueWindow{StartDate: tc.start, EndDate: tc.end, Period: tc.period}}
		if !errors.Is(validateTrackingFields(fields), ErrTrackingInvalid) {
			t.Errorf("accepted invalid window %+v", tc)
		}
	}
}

func TestTrackingFieldsKeepVagueTimeWithoutInventingDeadline(t *testing.T) {
	vague := "next week"
	fields := TrackingFields{Kind: "todo", Content: "submit the report", DueText: &vague, SourceRef: "message:one", SourceDate: "2026-10-23", SourceTimezone: "Asia/Shanghai"}
	if err := validateTrackingFields(fields); err != nil {
		t.Fatal(err)
	}
	fields.SourceTimezone = "not-a-timezone"
	if validateTrackingFields(fields) == nil {
		t.Fatal("unknown timezone accepted")
	}
	fields.SourceTimezone = "UTC"
	fields.SourceDate = "next week"
	if validateTrackingFields(fields) == nil {
		t.Fatal("relative source date accepted")
	}
}
func TestTrackingIdentityIsStableAndOwnerScoped(t *testing.T) {
	a := TrackingOwner{TenantID: "one", ActorID: "alice"}
	b := TrackingOwner{TenantID: "one", ActorID: "bob"}
	first, again := trackingStableID(a, "trip"), trackingStableID(a, "trip")
	if first != again || first == trackingStableID(b, "trip") {
		t.Fatal("unstable or cross-owner identity")
	}
	if trackingStableID(a, "trip") == trackingStableID(a, "other") {
		t.Fatal("different matter reused identity")
	}
}
