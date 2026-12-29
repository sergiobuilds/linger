package push

import (
	"net/http"
	"testing"
	"time"
)

func errorCode(t *testing.T, body map[string]any) string {
	t.Helper()
	errObj, ok := body["error"].(map[string]any)
	if !ok {
		t.Fatalf("missing error object in response body: %v", body)
	}
	code, _ := errObj["code"].(string)
	return code
}

func TestPerDevicePerDayQuotaAndNextDayReset(t *testing.T) {
	now := time.Date(2026, 11, 22, 10, 0, 0, 0, time.UTC)
	_, expo, server := newService(t, &now)
	grant := grantFor(t, server)

	windows := PerDevicePerDay / PerDevicePerMinute
	sent := 0
	for w := range windows {
		for i := range PerDevicePerMinute {
			status, body := send(t, server, grant, "decision", host)
			if status != http.StatusAccepted {
				t.Fatalf("window %d send %d (total %d): status %d, body %v", w, i, sent+1, status, body)
			}
			sent++
		}
		// Advance into a new minute window so PerDevicePerMinute resets while staying in the same UTC day.
		now = now.Add(time.Minute)
	}
	if sent != PerDevicePerDay {
		t.Fatalf("sent %d pushes, want %d", sent, PerDevicePerDay)
	}

	status, body := send(t, server, grant, "decision", host)
	if status != http.StatusTooManyRequests {
		t.Fatalf("301st push in same UTC day = %d (body %v), want %d", status, body, http.StatusTooManyRequests)
	}
	if code := errorCode(t, body); code != "RATE_LIMITED" {
		t.Fatalf("301st push error code = %q, want %q", code, "RATE_LIMITED")
	}
	if len(expo.requests) != PerDevicePerDay {
		t.Fatalf("expo received %d requests while day-limited, want %d", len(expo.requests), PerDevicePerDay)
	}

	// Advance into the next UTC day and verify sending resumes.
	now = time.Date(2026, 11, 23, 0, 0, 0, 0, time.UTC)
	status, body = send(t, server, grant, "decision", host)
	if status != http.StatusAccepted {
		t.Fatalf("next-day push = %d (body %v), want %d", status, body, http.StatusAccepted)
	}
	if len(expo.requests) != PerDevicePerDay+1 {
		t.Fatalf("expo received %d requests after next-day reset, want %d", len(expo.requests), PerDevicePerDay+1)
	}
}

func TestGrantsPerMinuteQuotaAndNextMinuteReset(t *testing.T) {
	now := time.Date(2026, 11, 22, 10, 0, 0, 0, time.UTC)
	_, _, server := newService(t, &now)

	requestBody := map[string]string{"expo_token": token, "host_id": host}
	for i := range GrantsPerMinute {
		status, body := post(t, server, "/v1/push/grants", requestBody)
		if status != http.StatusOK {
			t.Fatalf("grant %d: status %d, body %v", i+1, status, body)
		}
		if grant, _ := body["grant"].(string); grant == "" {
			t.Fatalf("grant %d: empty grant in body %v", i+1, body)
		}
	}

	status, body := post(t, server, "/v1/push/grants", requestBody)
	if status != http.StatusTooManyRequests {
		t.Fatalf("grant over per-minute limit = %d (body %v), want %d", status, body, http.StatusTooManyRequests)
	}
	if code := errorCode(t, body); code != "RATE_LIMITED" {
		t.Fatalf("grant rate-limit error code = %q, want %q", code, "RATE_LIMITED")
	}

	// Advance past the current minute window and verify grant issuance recovers.
	now = now.Add(time.Minute)
	status, body = post(t, server, "/v1/push/grants", requestBody)
	if status != http.StatusOK {
		t.Fatalf("grant after minute reset = %d (body %v), want %d", status, body, http.StatusOK)
	}
	if grant, _ := body["grant"].(string); grant == "" {
		t.Fatalf("grant after minute reset: empty grant in body %v", body)
	}
}
