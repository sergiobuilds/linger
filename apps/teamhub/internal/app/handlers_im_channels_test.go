package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgproto3"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/imchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const testIMChannelInternalToken = "internal-im-channel-token"

var imChannelGinModeOnce sync.Once

type recordingIMChannelObjectStore struct {
	artifactstore.ObjectStore
	mu          sync.Mutex
	putKeys     []string
	deletedKeys []string
}

func (s *recordingIMChannelObjectStore) Put(ctx context.Context, body io.Reader) (artifactstore.Object, error) {
	obj, err := s.ObjectStore.Put(ctx, body)
	if err == nil {
		s.mu.Lock()
		s.putKeys = append(s.putKeys, obj.Key)
		s.mu.Unlock()
	}
	return obj, err
}

func (s *recordingIMChannelObjectStore) Delete(ctx context.Context, key string) error {
	err := s.ObjectStore.Delete(ctx, key)
	if err == nil {
		s.mu.Lock()
		s.deletedKeys = append(s.deletedKeys, key)
		s.mu.Unlock()
	}
	return err
}

func (s *recordingIMChannelObjectStore) snapshot() (puts, deletes []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.putKeys...), append([]string(nil), s.deletedKeys...)
}

type fakeIMChannelStore struct {
	bindings       map[string]store.ImChannelBinding
	channelRooms   map[string]store.GetChannelRoomForActorRow
	decisions      map[string]store.GetIMChannelDecisionStateRow
	roomDocuments  map[string]bool
	clearedPending []string
}

func newFakeIMChannelStore() *fakeIMChannelStore {
	return &fakeIMChannelStore{
		bindings: map[string]store.ImChannelBinding{
			"imc_1": {
				ID:           "imc_1",
				TenantID:     "ten_1",
				AccountID:    "acc_1",
				HumanActorID: "act_1",
				Provider:     "wechat",
				Enabled:      true,
				ConfigJson:   []byte(`{"remote_user_id":"owner@im.wechat"}`),
			},
		},
		channelRooms: map[string]store.GetChannelRoomForActorRow{
			"ten_1:act_1:wechat": {
				RoomID:       "room_channel_wechat",
				AgentActorID: pgtype.Text{String: "act_am", Valid: true},
			},
		},
		decisions:     map[string]store.GetIMChannelDecisionStateRow{},
		roomDocuments: map[string]bool{},
	}
}

func (f *fakeIMChannelStore) GetAgentRuntimeLocalComputer(context.Context, string) (store.RuntimeLocalComputer, error) {
	return store.RuntimeLocalComputer{}, pgx.ErrNoRows
}

func (f *fakeIMChannelStore) ListIMChannelBindingsForActor(context.Context, store.ListIMChannelBindingsForActorParams) ([]store.ImChannelBinding, error) {
	return nil, nil
}

func (f *fakeIMChannelStore) GetIMChannelBindingForActor(context.Context, store.GetIMChannelBindingForActorParams) (store.ImChannelBinding, error) {
	return store.ImChannelBinding{}, pgx.ErrNoRows
}

func (f *fakeIMChannelStore) GetIMChannelBindingByID(_ context.Context, id string) (store.ImChannelBinding, error) {
	b, ok := f.bindings[id]
	if !ok {
		return store.ImChannelBinding{}, pgx.ErrNoRows
	}
	return b, nil
}

func (f *fakeIMChannelStore) ListEnabledIMChannelBindings(context.Context) ([]store.ListEnabledIMChannelBindingsRow, error) {
	return nil, nil
}

func (f *fakeIMChannelStore) ListEnabledIMChannelWakeRoomIDs(context.Context) ([]string, error) {
	return nil, nil
}

func (f *fakeIMChannelStore) HasEnabledIMChannelBindingForRoom(context.Context, string) (bool, error) {
	return false, nil
}

func (f *fakeIMChannelStore) GetChannelRoomForActor(_ context.Context, arg store.GetChannelRoomForActorParams) (store.GetChannelRoomForActorRow, error) {
	row, ok := f.channelRooms[arg.TenantID+":"+arg.HumanActorID+":"+arg.ChannelKind]
	if !ok {
		return store.GetChannelRoomForActorRow{}, pgx.ErrNoRows
	}
	return row, nil
}

func (f *fakeIMChannelStore) GetIMChannelDecisionState(_ context.Context, decisionID string) (store.GetIMChannelDecisionStateRow, error) {
	row, ok := f.decisions[decisionID]
	if !ok {
		return store.GetIMChannelDecisionStateRow{}, pgx.ErrNoRows
	}
	return row, nil
}

func (f *fakeIMChannelStore) ListDecisionsByMessages(context.Context, []string) ([]store.ListDecisionsByMessagesRow, error) {
	return nil, nil
}

func (f *fakeIMChannelStore) IsDocumentBoundToRoom(_ context.Context, arg store.IsDocumentBoundToRoomParams) (bool, error) {
	return f.roomDocuments[arg.RoomID+":"+arg.DocumentID], nil
}

func (f *fakeIMChannelStore) MarkIMChannelPairingStarted(context.Context, string) error { return nil }
func (f *fakeIMChannelStore) BeginIMChannelPairing(context.Context, store.BeginIMChannelPairingParams) (int64, error) {
	return 1, nil
}
func (f *fakeIMChannelStore) CompleteIMChannelSessionCleanup(context.Context, string) error {
	return nil
}
func (f *fakeIMChannelStore) UpsertIMChannelBinding(context.Context, store.UpsertIMChannelBindingParams) (store.ImChannelBinding, error) {
	return store.ImChannelBinding{}, nil
}
func (f *fakeIMChannelStore) SetIMChannelBindingEnabled(context.Context, store.SetIMChannelBindingEnabledParams) (store.SetIMChannelBindingEnabledRow, error) {
	return store.SetIMChannelBindingEnabledRow{}, pgx.ErrNoRows
}
func (f *fakeIMChannelStore) DeleteIMChannelBinding(context.Context, store.DeleteIMChannelBindingParams) (int64, error) {
	return 0, nil
}
func (f *fakeIMChannelStore) UpdateIMChannelRuntimeState(context.Context, store.UpdateIMChannelRuntimeStateParams) (int64, error) {
	return 0, nil
}
func (f *fakeIMChannelStore) ClearIMChannelPendingCardByDecision(_ context.Context, arg store.ClearIMChannelPendingCardByDecisionParams) error {
	f.clearedPending = append(f.clearedPending, arg.DecisionID)
	return nil
}
func (f *fakeIMChannelStore) MergeIMChannelAdapterState(context.Context, store.MergeIMChannelAdapterStateParams) error {
	return nil
}
func (f *fakeIMChannelStore) GetAnotherMeChat(context.Context, store.GetAnotherMeChatParams) (store.GetAnotherMeChatRow, error) {
	return store.GetAnotherMeChatRow{}, pgx.ErrNoRows
}

type fakeIMChannelCollab struct{}

func (fakeIMChannelCollab) OpenAnotherMeChannel(_ context.Context, _, _ string, channel httpapi.RoomChannel, _ string) (collaboration.DirectRoom, error) {
	return collaboration.DirectRoom{Status: http.StatusOK, Room: httpapi.Room{Id: "room_channel_" + channel}}, nil
}
func (fakeIMChannelCollab) CreateMessage(context.Context, string, string, httpapi.MessageCreateRequest, collaboration.MessageContent, string) (idempotency.Result, error) {
	return idempotency.Result{}, nil
}
func (fakeIMChannelCollab) ListMessages(context.Context, string, string, collaboration.Page, collaboration.MessageReadStages) (httpapi.MessagePage, error) {
	return httpapi.MessagePage{}, nil
}
func (fakeIMChannelCollab) ListRoomEvents(context.Context, string, string, int64, int32) (collaboration.RoomEventPage, error) {
	return collaboration.RoomEventPage{}, nil
}

type fakeIMChannelDecisions struct {
	mu           sync.Mutex
	calls        int
	lastAccount  string
	lastDecision string
	lastCmd      typedcard.DecisionAnswerCommand
	returnErr    error
}

func (f *fakeIMChannelDecisions) DecideDecision(_ context.Context, accountID, decisionID string, cmd typedcard.DecisionAnswerCommand) (typedcard.CreateResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	f.lastAccount = accountID
	f.lastDecision = decisionID
	f.lastCmd = cmd
	return typedcard.CreateResult{Status: http.StatusOK}, f.returnErr
}

type fakeIMChannelNode struct{}

func (fakeIMChannelNode) Plugins(context.Context) ([]imchannel.Plugin, error) { return nil, nil }
func (fakeIMChannelNode) Reconcile(context.Context) (int, error)              { return 0, nil }
func (fakeIMChannelNode) WakeRoom(context.Context, string) error              { return nil }
func (fakeIMChannelNode) StartPairing(context.Context, string, *imchannel.ChannelTarget) (imchannel.NodePairingResult, error) {
	return imchannel.NodePairingResult{}, nil
}
func (fakeIMChannelNode) PollPairing(context.Context, string) (imchannel.NodePairingResult, error) {
	return imchannel.NodePairingResult{}, nil
}
func (fakeIMChannelNode) SubmitPairingVerifyCode(context.Context, string, string) (imchannel.NodePairingResult, error) {
	return imchannel.NodePairingResult{}, nil
}

type fakeCommandReplayRow struct {
	requestHash    []byte
	resourceID     string
	responseStatus int32
	responseBody   []byte
	state          string
}

type fakeBoundDocument struct {
	documentID string
	versionID  string
	filename   string
	mediaType  string
	objectKey  string
	sha256Hex  string
	sizeBytes  int64
	tenantID   string
	ownerActor string
	ownerName  string
	accountID  string
}

// fakeIMChannelPostgres serves the minimal PostgreSQL wire protocol needed by
// collaboration.UploadMessageAttachment and document.GetLatestDownloadContent so
// internal/app unit tests can exercise real HTTP handlers without an external DB.
type fakeIMChannelPostgres struct {
	mu            sync.Mutex
	replays       map[string]fakeCommandReplayRow
	boundDoc      *fakeBoundDocument
	docQueryCount int
}

func newFakeIMChannelPostgres(t *testing.T) (*pgxpool.Pool, *fakeIMChannelPostgres) {
	t.Helper()
	state := &fakeIMChannelPostgres{
		replays: map[string]fakeCommandReplayRow{},
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })

	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go state.serveConn(conn)
		}
	}()

	cfg, err := pgxpool.ParseConfig("postgres://teamhub:teamhub@" + listener.Addr().String() + "/teamhub?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeExec
	pool, err := pgxpool.NewWithConfig(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool, state
}

type fakePGCol struct {
	name string
	oid  uint32
}

type fakePGResult struct {
	cols []fakePGCol
	rows [][][]byte
	tag  string
}

func (p *fakeIMChannelPostgres) serveConn(conn net.Conn) {
	defer conn.Close()
	backend := pgproto3.NewBackend(conn, conn)
	startup, err := backend.ReceiveStartupMessage()
	if err != nil {
		return
	}
	if _, ok := startup.(*pgproto3.SSLRequest); ok {
		_, _ = conn.Write([]byte{'N'})
		if _, err := backend.ReceiveStartupMessage(); err != nil {
			return
		}
	}
	if err := writePGMessages(backend,
		&pgproto3.AuthenticationOk{},
		&pgproto3.ParameterStatus{Name: "server_version", Value: "17.0"},
		&pgproto3.ParameterStatus{Name: "client_encoding", Value: "UTF8"},
		&pgproto3.ParameterStatus{Name: "TimeZone", Value: "UTC"},
		&pgproto3.ReadyForQuery{TxStatus: 'I'},
	); err != nil {
		return
	}

	var (
		parsedSQL    string
		boundParams  [][]byte
		boundFormats []int16
		txStatus     byte = 'I'
	)

	for {
		msg, err := backend.Receive()
		if err != nil {
			return
		}
		switch m := msg.(type) {
		case *pgproto3.Query:
			sqlText := strings.TrimSpace(m.String)
			upper := strings.ToUpper(sqlText)
			tag := "SELECT 0"
			switch {
			case strings.HasPrefix(upper, "BEGIN"):
				txStatus = 'T'
				tag = "BEGIN"
			case strings.HasPrefix(upper, "COMMIT"):
				txStatus = 'I'
				tag = "COMMIT"
			case strings.HasPrefix(upper, "ROLLBACK"):
				txStatus = 'I'
				tag = "ROLLBACK"
			}
			if err := writePGMessages(backend,
				&pgproto3.CommandComplete{CommandTag: []byte(tag)},
				&pgproto3.ReadyForQuery{TxStatus: txStatus},
			); err != nil {
				return
			}
		case *pgproto3.Parse:
			parsedSQL = m.Query
			backend.Send(&pgproto3.ParseComplete{})
		case *pgproto3.Bind:
			boundParams = m.Parameters
			boundFormats = m.ParameterFormatCodes
			backend.Send(&pgproto3.BindComplete{})
		case *pgproto3.Describe:
			res := p.describeQuery(parsedSQL)
			if len(res.cols) == 0 {
				backend.Send(&pgproto3.NoData{})
			} else {
				fields := make([]pgproto3.FieldDescription, len(res.cols))
				for i, col := range res.cols {
					fields[i] = pgproto3.FieldDescription{
						Name:        []byte(col.name),
						DataTypeOID: col.oid,
						Format:      0,
					}
				}
				backend.Send(&pgproto3.RowDescription{Fields: fields})
			}
		case *pgproto3.Execute:
			res := p.executeQuery(parsedSQL, boundParams, boundFormats)
			for _, row := range res.rows {
				backend.Send(&pgproto3.DataRow{Values: row})
			}
			backend.Send(&pgproto3.CommandComplete{CommandTag: []byte(res.tag)})
		case *pgproto3.Sync:
			if err := writePGMessages(backend, &pgproto3.ReadyForQuery{TxStatus: txStatus}); err != nil {
				return
			}
		case *pgproto3.Terminate:
			return
		}
	}
}

func writePGMessages(backend *pgproto3.Backend, msgs ...pgproto3.BackendMessage) error {
	for _, m := range msgs {
		backend.Send(m)
	}
	return backend.Flush()
}

func decodePGBytesParam(params [][]byte, formats []int16, idx int) []byte {
	if idx >= len(params) || params[idx] == nil {
		return nil
	}
	if idx < len(formats) && formats[idx] == 1 {
		return append([]byte(nil), params[idx]...)
	}
	raw := string(params[idx])
	if strings.HasPrefix(raw, `\x`) {
		decoded, err := hex.DecodeString(raw[2:])
		if err == nil {
			return decoded
		}
	}
	return append([]byte(nil), params[idx]...)
}

func decodePGInt32Param(params [][]byte, formats []int16, idx int) int32 {
	if idx >= len(params) || params[idx] == nil {
		return 0
	}
	if idx < len(formats) && formats[idx] == 1 && len(params[idx]) == 4 {
		return int32(binary.BigEndian.Uint32(params[idx]))
	}
	n, _ := strconv.ParseInt(string(params[idx]), 10, 32)
	return int32(n)
}

func encodePGByteaText(b []byte) []byte {
	if b == nil {
		return nil
	}
	return []byte(`\x` + hex.EncodeToString(b))
}

func (p *fakeIMChannelPostgres) describeQuery(sqlText string) fakePGResult {
	switch {
	case strings.Contains(sqlText, "FROM command_replays"):
		return fakePGResult{cols: []fakePGCol{
			{"request_hash", pgtype.ByteaOID},
			{"resource_id", pgtype.TextOID},
			{"response_status", pgtype.Int4OID},
			{"response_body", pgtype.ByteaOID},
			{"state", pgtype.TextOID},
			{"invocation_id", pgtype.TextOID},
		}}
	case strings.Contains(sqlText, "FROM rooms r"):
		return fakePGResult{cols: []fakePGCol{
			{"id", pgtype.TextOID},
			{"tenant_id", pgtype.TextOID},
			{"name", pgtype.TextOID},
			{"description", pgtype.TextOID},
			{"created_by_actor_id", pgtype.TextOID},
			{"next_room_seq", pgtype.Int8OID},
			{"created_at", pgtype.TimestamptzOID},
			{"updated_at", pgtype.TimestamptzOID},
			{"deletion_started_at", pgtype.TimestamptzOID},
			{"deletion_started_by_actor_id", pgtype.TextOID},
			{"deleted_at", pgtype.TimestamptzOID},
			{"deleted_by_actor_id", pgtype.TextOID},
			{"direct_human_actor_id", pgtype.TextOID},
			{"direct_agent_actor_id", pgtype.TextOID},
			{"parent_room_id", pgtype.TextOID},
			{"root_message_id", pgtype.TextOID},
			{"team_md_raw_markdown", pgtype.TextOID},
			{"team_md_collaborate_pattern", pgtype.TextOID},
			{"team_md_document", pgtype.JSONBOID},
			{"team_md_revision", pgtype.Int8OID},
			{"team_md_updated_at", pgtype.TimestamptzOID},
			{"team_md_updated_by_actor_id", pgtype.TextOID},
			{"channel_kind", pgtype.TextOID},
			{"channel_human_actor_id", pgtype.TextOID},
			{"channel_agent_actor_id", pgtype.TextOID},
		}}
	case strings.Contains(sqlText, "FROM actors") && strings.Contains(sqlText, "actors.kind='human'"):
		return fakePGResult{cols: []fakePGCol{
			{"id", pgtype.TextOID},
			{"tenant_id", pgtype.TextOID},
			{"kind", pgtype.TextOID},
			{"display_name", pgtype.TextOID},
			{"account_id", pgtype.TextOID},
			{"handle", pgtype.TextOID},
			{"created_at", pgtype.TimestamptzOID},
		}}
	case strings.Contains(sqlText, "SELECT id\nFROM rooms"):
		return fakePGResult{cols: []fakePGCol{{"id", pgtype.TextOID}}}
	case strings.Contains(sqlText, "PGGetProductAndVersion"):
		return fakePGResult{cols: []fakePGCol{
			{"product", pgtype.TextOID},
			{"version_num", pgtype.Int4OID},
			{"yb_listen_notify_enabled", pgtype.BoolOID},
		}}
	case strings.Contains(sqlText, "river_job"):
		cols := []fakePGCol{
			{"id", pgtype.Int8OID},
			{"args", pgtype.JSONBOID},
			{"attempt", pgtype.Int2OID},
			{"attempted_at", pgtype.TimestamptzOID},
			{"attempted_by", pgtype.TextArrayOID},
			{"created_at", pgtype.TimestamptzOID},
			{"errors", pgtype.JSONBArrayOID},
			{"finalized_at", pgtype.TimestamptzOID},
			{"kind", pgtype.TextOID},
			{"max_attempts", pgtype.Int2OID},
			{"metadata", pgtype.JSONBOID},
			{"priority", pgtype.Int2OID},
			{"queue", pgtype.TextOID},
			{"state", pgtype.TextOID},
			{"scheduled_at", pgtype.TimestamptzOID},
			{"tags", pgtype.VarcharArrayOID},
			{"unique_key", pgtype.ByteaOID},
			{"unique_states", pgtype.TextOID},
		}
		if strings.Contains(sqlText, "unique_skipped_as_duplicate") {
			cols = append(cols, fakePGCol{"unique_skipped_as_duplicate", pgtype.BoolOID})
		}
		return fakePGResult{cols: cols}
	case strings.Contains(sqlText, "resolve_human_document_access_v2"):
		return fakePGResult{cols: []fakePGCol{
			{"id", pgtype.TextOID},
			{"tenant_id", pgtype.TextOID},
			{"title", pgtype.TextOID},
			{"format", pgtype.TextOID},
			{"representation_format", pgtype.TextOID},
			{"status", pgtype.TextOID},
			{"created_at", pgtype.TimestamptzOID},
			{"updated_at", pgtype.TimestamptzOID},
			{"owner_id", pgtype.TextOID},
			{"owner_kind", pgtype.TextOID},
			{"owner_name", pgtype.TextOID},
			{"creator_id", pgtype.TextOID},
			{"creator_kind", pgtype.TextOID},
			{"creator_name", pgtype.TextOID},
			{"version_id", pgtype.TextOID},
			{"version_number", pgtype.Int4OID},
			{"sha256", pgtype.TextOID},
			{"can_manage", pgtype.BoolOID},
			{"can_write", pgtype.BoolOID},
			{"can_comment", pgtype.BoolOID},
			{"draft_available", pgtype.BoolOID},
			{"content_role", pgtype.TextOID},
			{"access_sources", pgtype.JSONBOID},
			{"wiki_page", pgtype.BoolOID},
			{"actor_id", pgtype.TextOID},
			{"read_at", pgtype.TimestamptzOID},
		}}
	case strings.Contains(sqlText, "FROM document_context_bindings"):
		return fakePGResult{cols: []fakePGCol{
			{"binding_kind", pgtype.TextOID},
			{"context_id", pgtype.TextOID},
			{"label", pgtype.TextOID},
			{"page_key", pgtype.TextOID},
		}}
	case strings.Contains(sqlText, "FROM document_versions version JOIN actors"):
		return fakePGResult{cols: []fakePGCol{
			{"id", pgtype.TextOID},
			{"document_id", pgtype.TextOID},
			{"version_number", pgtype.Int4OID},
			{"filename", pgtype.TextOID},
			{"representation_format", pgtype.TextOID},
			{"media_type", pgtype.TextOID},
			{"size_bytes", pgtype.Int8OID},
			{"sha256", pgtype.TextOID},
			{"source", pgtype.TextOID},
			{"source_revision_id", pgtype.TextOID},
			{"base_version_id", pgtype.TextOID},
			{"source_invocation_id", pgtype.TextOID},
			{"exporter_schema_version", pgtype.Int4OID},
			{"created_at", pgtype.TimestamptzOID},
			{"actor_id", pgtype.TextOID},
			{"actor_tenant_id", pgtype.TextOID},
			{"actor_kind", pgtype.TextOID},
			{"actor_display_name", pgtype.TextOID},
		}}
	case strings.Contains(sqlText, "SELECT content_object_id FROM document_versions"):
		return fakePGResult{cols: []fakePGCol{{"content_object_id", pgtype.TextOID}}}
	default:
		return fakePGResult{}
	}
}

func (p *fakeIMChannelPostgres) executeQuery(sqlText string, params [][]byte, formats []int16) fakePGResult {
	const ts = "2026-01-01 00:00:00+00"
	switch {
	case strings.Contains(sqlText, "pg_advisory_xact_lock"):
		return fakePGResult{tag: "SELECT 1"}
	case strings.Contains(sqlText, "FROM command_replays"):
		key := string(params[0]) + "|" + string(params[1]) + "|" + string(params[2])
		p.mu.Lock()
		row, ok := p.replays[key]
		p.mu.Unlock()
		if !ok {
			return fakePGResult{tag: "SELECT 0"}
		}
		return fakePGResult{
			rows: [][][]byte{{
				encodePGByteaText(row.requestHash),
				[]byte(row.resourceID),
				[]byte(strconv.FormatInt(int64(row.responseStatus), 10)),
				encodePGByteaText(row.responseBody),
				[]byte(row.state),
				nil,
			}},
			tag: "SELECT 1",
		}
	case strings.Contains(sqlText, "INSERT INTO command_replays"):
		key := string(params[0]) + "|" + string(params[1]) + "|" + string(params[2])
		row := fakeCommandReplayRow{
			requestHash:    decodePGBytesParam(params, formats, 3),
			state:          string(params[4]),
			resourceID:     string(params[5]),
			responseStatus: decodePGInt32Param(params, formats, 6),
			responseBody:   decodePGBytesParam(params, formats, 7),
		}
		p.mu.Lock()
		p.replays[key] = row
		p.mu.Unlock()
		return fakePGResult{tag: "INSERT 0 1"}
	case strings.Contains(sqlText, "FROM rooms r"):
		roomID := string(params[0])
		return fakePGResult{
			rows: [][][]byte{{
				[]byte(roomID), []byte("ten_1"), []byte("WeChat Channel"), nil, []byte("act_1"),
				[]byte("1"), []byte(ts), []byte(ts),
				nil, nil, nil, nil,
				nil, nil, nil, nil,
				[]byte(""), nil, nil,
				[]byte("0"), nil, nil,
				[]byte("wechat"), []byte("act_1"), []byte("act_am"),
			}},
			tag: "SELECT 1",
		}
	case strings.Contains(sqlText, "FROM actors") && strings.Contains(sqlText, "actors.kind='human'"):
		return fakePGResult{
			rows: [][][]byte{{
				[]byte("act_1"), []byte("ten_1"), []byte("human"), []byte("Alice"),
				[]byte("acc_1"), nil, []byte(ts),
			}},
			tag: "SELECT 1",
		}
	case strings.Contains(sqlText, "SELECT id\nFROM rooms"):
		return fakePGResult{
			rows: [][][]byte{{params[0]}},
			tag:  "SELECT 1",
		}
	case strings.Contains(sqlText, "PGGetProductAndVersion"):
		return fakePGResult{
			rows: [][][]byte{{[]byte("PostgreSQL 17.0"), []byte("170000"), []byte("f")}},
			tag:  "SELECT 1",
		}
	case strings.Contains(sqlText, "river_job"):
		row := [][]byte{
			[]byte("1"), []byte(`{}`), []byte("0"), nil, nil,
			[]byte(ts), nil, nil, []byte("message_attachment_expiry"), []byte("25"),
			[]byte(`{}`), []byte("1"), []byte("default"), []byte("scheduled"), []byte(ts),
			[]byte("{}"), nil, nil,
		}
		if strings.Contains(sqlText, "unique_skipped_as_duplicate") {
			row = append(row, []byte("f"))
		}
		return fakePGResult{
			rows: [][][]byte{row},
			tag:  "INSERT 0 1",
		}
	case strings.Contains(sqlText, "resolve_human_document_access_v2"):
		p.mu.Lock()
		p.docQueryCount++
		doc := p.boundDoc
		p.mu.Unlock()
		if doc == nil || string(params[0]) != doc.accountID || string(params[1]) != doc.documentID {
			return fakePGResult{tag: "SELECT 0"}
		}
		sources := `[{"schema_version":2,"source_id":"src_1","source_version":1,"source_kind":"owner","status":"active","role":"owner","provenance":{"schema_version":2,"kind":"owner"}}]`
		return fakePGResult{
			rows: [][][]byte{{
				[]byte(doc.documentID), []byte(doc.tenantID), []byte(doc.filename), []byte("plain_text"), []byte("plain_text"),
				[]byte("active"), []byte(ts), []byte(ts),
				[]byte(doc.ownerActor), []byte("human"), []byte(doc.ownerName),
				[]byte(doc.ownerActor), []byte("human"), []byte(doc.ownerName),
				[]byte(doc.versionID), []byte("1"), []byte(doc.sha256Hex),
				[]byte("t"), []byte("t"), []byte("t"),
				[]byte("f"), []byte("owner"), []byte(sources),
				[]byte("f"), []byte(doc.ownerActor), []byte(ts),
			}},
			tag: "SELECT 1",
		}
	case strings.Contains(sqlText, "FROM document_context_bindings"):
		return fakePGResult{tag: "SELECT 0"}
	case strings.Contains(sqlText, "FROM document_versions version JOIN actors"):
		p.mu.Lock()
		doc := p.boundDoc
		p.mu.Unlock()
		if doc == nil || string(params[0]) != doc.versionID {
			return fakePGResult{tag: "SELECT 0"}
		}
		return fakePGResult{
			rows: [][][]byte{{
				[]byte(doc.versionID), []byte(doc.documentID), []byte("1"),
				[]byte(doc.filename), []byte("plain_text"), []byte(doc.mediaType),
				[]byte(strconv.FormatInt(doc.sizeBytes, 10)), []byte(doc.sha256Hex),
				[]byte("upload"), nil, nil, nil,
				[]byte("0"), []byte(ts),
				[]byte(doc.ownerActor), []byte(doc.tenantID), []byte("human"), []byte(doc.ownerName),
			}},
			tag: "SELECT 1",
		}
	case strings.Contains(sqlText, "SELECT content_object_id FROM document_versions"):
		p.mu.Lock()
		doc := p.boundDoc
		p.mu.Unlock()
		if doc == nil {
			return fakePGResult{tag: "SELECT 0"}
		}
		return fakePGResult{
			rows: [][][]byte{{[]byte(doc.objectKey)}},
			tag:  "SELECT 1",
		}
	default:
		return fakePGResult{tag: "SELECT 0"}
	}
}

type imChannelTestHarness struct {
	app       *App
	engine    *gin.Engine
	imStore   *fakeIMChannelStore
	decisions *fakeIMChannelDecisions
	artifacts *recordingIMChannelObjectStore
	pgState   *fakeIMChannelPostgres
}

func newIMChannelTestHarness(t *testing.T) *imChannelTestHarness {
	t.Helper()
	imChannelGinModeOnce.Do(func() { gin.SetMode(gin.TestMode) })

	localObjects, err := artifactstore.NewLocalStore(t.TempDir(), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	artifacts := &recordingIMChannelObjectStore{ObjectStore: localObjects}
	pool, pgState := newFakeIMChannelPostgres(t)
	imStore := newFakeIMChannelStore()
	decisions := &fakeIMChannelDecisions{}

	secretKey := base64.StdEncoding.EncodeToString([]byte("01234567890123456789012345678901"))
	box, err := secretbox.New(secretKey)
	if err != nil {
		t.Fatal(err)
	}
	logger := slog.New(slog.DiscardHandler)
	docs := document.NewWithObjectStore(pool, artifacts)
	collab := collaboration.New(pool, artifacts, docs, nil, []byte("01234567890123456789012345678901"), logger)
	imSvc := imchannel.New(imStore, fakeIMChannelCollab{}, decisions, box, fakeIMChannelNode{}, logger)

	app := &App{
		cfg: config.ForTest(func(c *config.Config) {
			c.TeamHubInternalToken = testIMChannelInternalToken
			c.ArtifactMaxBytes = 1 << 20
		}),
		logger:        logger,
		artifacts:     artifacts,
		collaboration: collab,
		documents:     docs,
		imChannels:    imSvc,
	}
	engine := gin.New()
	engine.Use(gin.Recovery())
	engine.Use(func(c *gin.Context) { c.Set("request_id", "request-im-channel-test") })
	app.registerContractRoutes(engine)

	return &imChannelTestHarness{
		app:       app,
		engine:    engine,
		imStore:   imStore,
		decisions: decisions,
		artifacts: artifacts,
		pgState:   pgState,
	}
}

func buildIMAttachmentMultipart(t *testing.T, filename, mediaType string, payload []byte) (*bytes.Buffer, string) {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	if err := writer.WriteField("filename", filename); err != nil {
		t.Fatal(err)
	}
	if err := writer.WriteField("media_type", mediaType); err != nil {
		t.Fatal(err)
	}
	part, err := writer.CreateFormFile("content", filename)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(payload); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return &body, writer.FormDataContentType()
}

func TestUploadInternalIMChannelAttachmentRequiresIdempotencyKey(t *testing.T) {
	t.Parallel()
	h := newIMChannelTestHarness(t)

	for _, tc := range []struct {
		name        string
		key         string
		direct      bool
		wantMessage string
	}{
		{name: "missing header via router", key: "", wantMessage: "Header parameter Idempotency-Key is required, but not found"},
		{name: "malformed header via router", key: "bad", wantMessage: "a valid Idempotency-Key is required"},
		{name: "missing header directly on handler", key: "", direct: true, wantMessage: "a valid Idempotency-Key is required"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body, contentType := buildIMAttachmentMultipart(t, "note.txt", "text/plain", []byte("hello"))
			req := httptest.NewRequest(http.MethodPost, "/internal/v1/channels/bindings/imc_1/attachments", body)
			req.Header.Set("Authorization", "Bearer "+testIMChannelInternalToken)
			req.Header.Set("Content-Type", contentType)
			if tc.key != "" {
				req.Header.Set("Idempotency-Key", tc.key)
			}
			recorder := httptest.NewRecorder()
			if tc.direct {
				c, _ := gin.CreateTestContext(recorder)
				c.Request = req
				c.Params = gin.Params{{Key: "bindingId", Value: "imc_1"}}
				c.Set("request_id", "request-im-channel-test")
				h.app.uploadInternalIMChannelAttachment(c)
			} else {
				h.engine.ServeHTTP(recorder, req)
			}

			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("status=%d want=400 body=%s", recorder.Code, recorder.Body.String())
			}
			var errResp httpapi.ErrorResponse
			if err := json.Unmarshal(recorder.Body.Bytes(), &errResp); err != nil {
				t.Fatalf("decode error response: %v (%s)", err, recorder.Body.String())
			}
			if errResp.Error.Code != "INVALID_IDEMPOTENCY_KEY" || errResp.Error.Message != tc.wantMessage {
				t.Fatalf("unexpected error payload: %+v want message=%q", errResp.Error, tc.wantMessage)
			}
			puts, _ := h.artifacts.snapshot()
			if len(puts) != 0 {
				t.Fatalf("missing/invalid Idempotency-Key wrote artifact objects: %v", puts)
			}
		})
	}
}

func TestUploadInternalIMChannelAttachmentIdempotencyAndOrphanCleanup(t *testing.T) {
	t.Parallel()
	h := newIMChannelTestHarness(t)

	const idemKey = "im-channel-attach-key-1"
	postAttachment := func(filename string, payload []byte) *httptest.ResponseRecorder {
		t.Helper()
		body, contentType := buildIMAttachmentMultipart(t, filename, "text/plain", payload)
		req := httptest.NewRequest(http.MethodPost, "/internal/v1/channels/bindings/imc_1/attachments", body)
		req.Header.Set("Authorization", "Bearer "+testIMChannelInternalToken)
		req.Header.Set("Content-Type", contentType)
		req.Header.Set("Idempotency-Key", idemKey)
		recorder := httptest.NewRecorder()
		h.engine.ServeHTTP(recorder, req)
		return recorder
	}

	// 1. Positive control: fresh Idempotency-Key succeeds and retains the object.
	firstResp := postAttachment("report.txt", []byte("first attachment payload"))
	if firstResp.Code != http.StatusCreated {
		t.Fatalf("initial upload status=%d want=201 body=%s", firstResp.Code, firstResp.Body.String())
	}
	var firstBody teamhubinternal.InternalIMChannelAttachmentUploadResponse
	if err := json.Unmarshal(firstResp.Body.Bytes(), &firstBody); err != nil || strings.TrimSpace(firstBody.Id) == "" {
		t.Fatalf("initial upload response=%s err=%v", firstResp.Body.String(), err)
	}
	puts, deletes := h.artifacts.snapshot()
	if len(puts) != 1 || len(deletes) != 0 {
		t.Fatalf("after initial upload puts=%v deletes=%v, want 1 put and 0 deletes", puts, deletes)
	}
	committedKey := puts[0]
	if _, err := h.artifacts.Head(t.Context(), committedKey); err != nil {
		t.Fatalf("committed object %q missing from store: %v", committedKey, err)
	}

	// 2. Idempotent replay with identical payload returns the original upload ID
	// and cleans up the duplicate newly uploaded object.
	replayResp := postAttachment("report.txt", []byte("first attachment payload"))
	if replayResp.Code != http.StatusCreated {
		t.Fatalf("idempotent replay status=%d want=201 body=%s", replayResp.Code, replayResp.Body.String())
	}
	var replayBody teamhubinternal.InternalIMChannelAttachmentUploadResponse
	if err := json.Unmarshal(replayResp.Body.Bytes(), &replayBody); err != nil || replayBody.Id != firstBody.Id {
		t.Fatalf("replay id=%q want=%q (body=%s err=%v)", replayBody.Id, firstBody.Id, replayResp.Body.String(), err)
	}
	puts, deletes = h.artifacts.snapshot()
	if len(puts) != 2 || len(deletes) != 1 || deletes[0] != puts[1] {
		t.Fatalf("after replay puts=%v deletes=%v, want second object deleted", puts, deletes)
	}
	if _, err := h.artifacts.Head(t.Context(), puts[1]); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("duplicate replay object %q was not deleted: err=%v", puts[1], err)
	}

	// 3. Reusing the same Idempotency-Key with a different payload fails with
	// 409 IDEMPOTENCY_KEY_REUSED and cleans up the orphan object via DeleteDetached.
	conflictResp := postAttachment("report.txt", []byte("different payload reusing key"))
	if conflictResp.Code != http.StatusConflict {
		t.Fatalf("conflict upload status=%d want=409 body=%s", conflictResp.Code, conflictResp.Body.String())
	}
	var errResp httpapi.ErrorResponse
	if err := json.Unmarshal(conflictResp.Body.Bytes(), &errResp); err != nil {
		t.Fatalf("decode conflict response: %v (%s)", err, conflictResp.Body.String())
	}
	if errResp.Error.Code != "IDEMPOTENCY_KEY_REUSED" {
		t.Fatalf("conflict error code=%q want=IDEMPOTENCY_KEY_REUSED", errResp.Error.Code)
	}
	puts, deletes = h.artifacts.snapshot()
	if len(puts) != 3 || len(deletes) != 2 || deletes[1] != puts[2] {
		t.Fatalf("after conflict puts=%v deletes=%v, want orphan object %q deleted", puts, deletes, puts[len(puts)-1])
	}
	if _, err := h.artifacts.Head(t.Context(), puts[2]); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("orphan conflict object %q still exists in artifact store: err=%v", puts[2], err)
	}
	if _, err := h.artifacts.Head(t.Context(), committedKey); err != nil {
		t.Fatalf("original committed object %q should remain intact: %v", committedKey, err)
	}
}

func TestDownloadInternalIMChannelDocumentEnforcesRoomBinding(t *testing.T) {
	t.Parallel()
	h := newIMChannelTestHarness(t)

	secretBytes := []byte("confidential room document bytes")
	obj, err := h.artifacts.Put(t.Context(), bytes.NewReader(secretBytes))
	if err != nil {
		t.Fatal(err)
	}
	h.pgState.mu.Lock()
	h.pgState.boundDoc = &fakeBoundDocument{
		documentID: "doc_bound",
		versionID:  "ver_bound_1",
		filename:   "report.txt",
		mediaType:  "text/plain",
		objectKey:  obj.Key,
		sha256Hex:  hex.EncodeToString(obj.SHA256[:]),
		sizeBytes:  obj.Size,
		tenantID:   "ten_1",
		ownerActor: "act_1",
		ownerName:  "Alice",
		accountID:  "acc_1",
	}
	h.pgState.mu.Unlock()
	h.imStore.roomDocuments["room_channel_wechat:doc_bound"] = true

	// Unbound document is rejected with 404 before touching document storage.
	unboundReq := httptest.NewRequest(http.MethodGet, "/internal/v1/channels/bindings/imc_1/documents/doc_unbound", nil)
	unboundReq.Header.Set("Authorization", "Bearer "+testIMChannelInternalToken)
	unboundRec := httptest.NewRecorder()
	h.engine.ServeHTTP(unboundRec, unboundReq)
	if unboundRec.Code != http.StatusNotFound {
		t.Fatalf("unbound document status=%d want=404 body=%s", unboundRec.Code, unboundRec.Body.String())
	}
	if bytes.Contains(unboundRec.Body.Bytes(), secretBytes) {
		t.Fatalf("unbound document response leaked document bytes")
	}
	var errResp httpapi.ErrorResponse
	if err := json.Unmarshal(unboundRec.Body.Bytes(), &errResp); err != nil || errResp.Error.Code != "CHANNEL_NOT_FOUND" {
		t.Fatalf("unbound document error=%+v err=%v", errResp, err)
	}
	h.pgState.mu.Lock()
	docQueriesAfterUnbound := h.pgState.docQueryCount
	h.pgState.mu.Unlock()
	if docQueriesAfterUnbound != 0 {
		t.Fatalf("unbound document queried document service %d times, want 0", docQueriesAfterUnbound)
	}

	// Positive control: bound room document downloads with no-store headers and exact bytes.
	boundReq := httptest.NewRequest(http.MethodGet, "/internal/v1/channels/bindings/imc_1/documents/doc_bound", nil)
	boundReq.Header.Set("Authorization", "Bearer "+testIMChannelInternalToken)
	boundRec := httptest.NewRecorder()
	h.engine.ServeHTTP(boundRec, boundReq)
	if boundRec.Code != http.StatusOK {
		t.Fatalf("bound document status=%d want=200 body=%s", boundRec.Code, boundRec.Body.String())
	}
	if got := boundRec.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("Cache-Control=%q want=private, no-store", got)
	}
	if got := boundRec.Header().Get("Content-Disposition"); !strings.Contains(got, "report.txt") {
		t.Fatalf("Content-Disposition=%q missing filename", got)
	}
	if !bytes.Equal(boundRec.Body.Bytes(), secretBytes) {
		t.Fatalf("downloaded bytes=%q want=%q", boundRec.Body.String(), string(secretBytes))
	}
}

func TestDecideInternalIMChannelDecisionStatusAndErrorMapping(t *testing.T) {
	t.Parallel()
	h := newIMChannelTestHarness(t)
	h.imStore.decisions["dec_in_room"] = store.GetIMChannelDecisionStateRow{
		RoomID: "room_channel_wechat",
		Status: "pending",
		Open:   true,
	}
	h.imStore.decisions["dec_other_room"] = store.GetIMChannelDecisionStateRow{
		RoomID: "room_private_other",
		Status: "pending",
		Open:   true,
	}

	postDecision := func(decisionID, rawBody string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/internal/v1/channels/bindings/imc_1/decisions/"+decisionID, strings.NewReader(rawBody))
		req.Header.Set("Authorization", "Bearer "+testIMChannelInternalToken)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.engine.ServeHTTP(rec, req)
		return rec
	}

	t.Run("valid in-room decision returns 204 and clears pending card", func(t *testing.T) {
		h.decisions.returnErr = nil
		rec := postDecision("dec_in_room", `{"expected_version":1,"decision":"approve"}`)
		if rec.Code != http.StatusNoContent {
			t.Fatalf("status=%d want=204 body=%s", rec.Code, rec.Body.String())
		}
		if h.decisions.lastAccount != "acc_1" || h.decisions.lastDecision != "dec_in_room" ||
			h.decisions.lastCmd.ExpectedVersion != 1 || h.decisions.lastCmd.Decision != "approve" {
			t.Fatalf("recorded decision call=(%q, %q, %+v)", h.decisions.lastAccount, h.decisions.lastDecision, h.decisions.lastCmd)
		}
		if len(h.imStore.clearedPending) == 0 || h.imStore.clearedPending[len(h.imStore.clearedPending)-1] != "dec_in_room" {
			t.Fatalf("pending card was not cleared: %v", h.imStore.clearedPending)
		}
	})

	t.Run("ErrConflict maps to 409 CONFLICT", func(t *testing.T) {
		h.decisions.returnErr = typedcard.ErrConflict
		rec := postDecision("dec_in_room", `{"expected_version":1,"decision":"approve"}`)
		if rec.Code != http.StatusConflict {
			t.Fatalf("status=%d want=409 body=%s", rec.Code, rec.Body.String())
		}
		var errResp httpapi.ErrorResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &errResp); err != nil || errResp.Error.Code != "CONFLICT" {
			t.Fatalf("error response=%+v err=%v", errResp, err)
		}

		// Also confirm plain imchannel.ErrConflict maps to 409 CONFLICT.
		directRec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(directRec)
		c.Set("request_id", "request-im-conflict")
		if !h.app.writeIMChannelError(c, "test conflict", imchannel.ErrConflict) {
			t.Fatal("writeIMChannelError returned false for ErrConflict")
		}
		if directRec.Code != http.StatusConflict || !strings.Contains(directRec.Body.String(), `"code":"CONFLICT"`) {
			t.Fatalf("direct ErrConflict status=%d body=%s", directRec.Code, directRec.Body.String())
		}
	})

	t.Run("ErrNotFound maps to 404 CHANNEL_NOT_FOUND", func(t *testing.T) {
		h.decisions.returnErr = nil
		for _, tc := range []struct {
			name       string
			decisionID string
			engineErr  error
		}{
			{name: "foreign room decision", decisionID: "dec_other_room"},
			{name: "missing decision", decisionID: "dec_missing"},
			{name: "decision engine ErrNotFound", decisionID: "dec_in_room", engineErr: typedcard.ErrNotFound},
		} {
			t.Run(tc.name, func(t *testing.T) {
				h.decisions.returnErr = tc.engineErr
				rec := postDecision(tc.decisionID, `{"expected_version":1,"decision":"approve"}`)
				if rec.Code != http.StatusNotFound {
					t.Fatalf("status=%d want=404 body=%s", rec.Code, rec.Body.String())
				}
				var errResp httpapi.ErrorResponse
				if err := json.Unmarshal(rec.Body.Bytes(), &errResp); err != nil || errResp.Error.Code != "CHANNEL_NOT_FOUND" {
					t.Fatalf("error response=%+v err=%v", errResp, err)
				}
			})
		}
	})

	t.Run("malformed JSON maps to 400 INVALID_REQUEST", func(t *testing.T) {
		rec := postDecision("dec_in_room", `{invalid`)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), `"code":"INVALID_REQUEST"`) {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
	})
}
