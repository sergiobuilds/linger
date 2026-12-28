package reminder

import (
	"errors"
	"testing"
	"time"
)

func TestTrackingEstimatedEndUsesLocalCalendar(t *testing.T) {
	text := "next week"
	for _, tc := range []struct{ date, period, want string }{
		{"2026-03-08", "day", "2026-03-08T23:59:59-04:00"},
		{"2026-11-01", "day", "2026-11-01T23:59:59-05:00"},
		{"2026-12-31", "morning", "2026-12-31T12:00:00-05:00"},
		{"2027-01-03", "afternoon", "2027-01-03T18:00:00-05:00"},
	} {
		fields := TrackingFields{Kind: "todo", Content: "Submit the report", DueText: &text, SourceRef: "message:one", SourceDate: "2026-03-01", SourceTimezone: "America/New_York", DueInference: &DueInference{EndDate: tc.date, Period: tc.period}}
		if err := fields.normalize(); err != nil || fields.DueAt == nil || fields.DueAt.Format(time.RFC3339) != tc.want {
			t.Fatalf("got %v (%v), want %s", fields.DueAt, err, tc.want)
		}
	}
}

func TestTrackingRejectsInvalidEstimate(t *testing.T) {
	text := "next week"
	exact := time.Date(2026, 10, 25, 14, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		date, period string
		text         *string
		due          *time.Time
	}{
		{"2026-02-29", "day", &text, nil},
		{"2026-10-25", "unknown", &text, nil},
		{"2026-10-25", "day", nil, nil},
		{"2026-10-25", "day", &text, &exact},
	} {
		fields := TrackingFields{Kind: "todo", Content: "Submit the report", SourceRef: "message:one", SourceDate: "2026-10-17", SourceTimezone: "UTC", DueText: tc.text, DueAt: tc.due, DueInference: &DueInference{EndDate: tc.date, Period: tc.period}}
		if !errors.Is(fields.normalize(), ErrTrackingInvalid) {
			t.Errorf("accepted invalid estimate %+v", tc)
		}
	}
}

func TestTrackingFieldsKeepVagueTimeWithoutInventingDeadline(t *testing.T) {
	vague := "next week"
	fields := TrackingFields{Kind: "todo", Content: "submit the report", DueText: &vague, SourceRef: "message:one", SourceDate: "2026-10-23", SourceTimezone: "Asia/Shanghai"}
	if err := fields.normalize(); err != nil {
		t.Fatal(err)
	}
	fields.SourceTimezone = "not-a-timezone"
	if fields.normalize() == nil {
		t.Fatal("unknown timezone accepted")
	}
	fields.SourceTimezone = "UTC"
	fields.SourceDate = "next week"
	if fields.normalize() == nil {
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
