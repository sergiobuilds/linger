package store

import (
	"strings"
	"testing"
)

func TestUserFacingQueriesExcludeInternalSkydiveChannel(t *testing.T) {
	queries := []struct {
		name string
		sql  string
	}{
		{"ListRoomsForTenantAccount", listRoomsForTenantAccount},
		{"SearchTenantMessagesForAccount", searchTenantMessagesForAccount},
		{"ListRunningRoomIDsForTenantAccount", listRunningRoomIDsForTenantAccount},
		{"ListFailedRoomIDsForTenantAccount", listFailedRoomIDsForTenantAccount},
		{"FindVoiceLiveRoomsForAccount", findVoiceLiveRoomsForAccount},
		{"ListVoiceLiveTodayMessages", listVoiceLiveTodayMessages},
		{"SearchVoiceLiveMessagesForAccount", searchVoiceLiveMessagesForAccount},
		{"GetMobilePushMessage", getMobilePushMessage},
		{"GetMobilePushFailedRun", getMobilePushFailedRun},
		{"GetBrowserTakeoverAlertRoom", getBrowserTakeoverAlertRoom},
	}
	for _, q := range queries {
		if !strings.Contains(q.sql, "<>'skydive'") {
			t.Errorf("%s SQL must exclude internal skydive channel rooms", q.name)
		}
	}
}
