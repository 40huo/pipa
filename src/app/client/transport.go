package client

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

// RPCRejectedError 表示服务端明确拒绝（如 401/400），绝不静默进入离线 Outbox。
type RPCRejectedError struct {
	Status  int
	Code    string
	Message string
}

func (e *RPCRejectedError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return fmt.Sprintf("RPC 失败（HTTP %d）", e.Status)
}

// SubscribeHandlers 接收 WS 增量事件、实时流式片段与通知。
type SubscribeHandlers struct {
	OnDelta            func(frameType string)
	OnStream           func(projectID string, chunk FocusStreamChunk)
	OnNotification     func(n PushNotification)
	OnConnectionChange func(connected bool)
}

// Transport 统一传输契约：生产使用 HTTPTransport，无头单测注入 FixtureTransport。
type Transport interface {
	Call(ctx context.Context, method string, params map[string]any, out any) error
	Subscribe(handlers SubscribeHandlers) (stop func())
	WatchProject(projectID string)
	SteerProject(projectID, text string)
	OutboxCount() int
	FlushOutbox(ctx context.Context) (int, error)
}

var mutatingMethods = map[string]bool{
	"projects.create":  true,
	"projects.send":    true,
	"tasks.create":     true,
	"tasks.update":     true,
	"gates.resolve":    true,
	"schedules.create": true,
	"schedules.toggle": true,
	"bb.put":           true,
	"teach.start":      true,
	"teach.step":       true,
	"teach.finish":     true,
}

// HTTPTransport 通过 JSON-RPC + Hibernating WebSocket 连接 Cloudflare Worker 或本地 Bun Daemon。
type HTTPTransport struct {
	baseURL    string
	token      string
	httpClient *http.Client
	outboxPath string

	seq atomic.Int64

	mu             sync.Mutex
	outbox         []QueuedMutation
	lastEventSeq   int64
	lastBbSeq      int64
	watchedProject string
	activeWS       *websocket.Conn
}

type HTTPTransportOptions struct {
	OutboxPath string
	HTTPClient *http.Client
}

func NewHTTPTransport(baseURL, token string, opts ...HTTPTransportOptions) *HTTPTransport {
	if strings.TrimSpace(baseURL) == "" {
		baseURL = "http://127.0.0.1:7421"
	}
	t := &HTTPTransport{
		baseURL: strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		token:   strings.TrimSpace(token),
		httpClient: &http.Client{
			Timeout: 30 * time.Second,
		},
	}
	if len(opts) > 0 {
		if opts[0].HTTPClient != nil {
			t.httpClient = opts[0].HTTPClient
		}
		t.outboxPath = opts[0].OutboxPath
	}
	t.loadOutbox()
	return t
}

func (t *HTTPTransport) loadOutbox() {
	if t.outboxPath == "" {
		return
	}
	raw, err := os.ReadFile(t.outboxPath)
	if err != nil {
		return
	}
	var items []QueuedMutation
	if json.Unmarshal(raw, &items) == nil {
		t.outbox = items
	}
}

func (t *HTTPTransport) saveOutboxLocked() {
	if t.outboxPath == "" {
		return
	}
	_ = os.MkdirAll(filepath.Dir(t.outboxPath), 0o700)
	raw, err := json.Marshal(t.outbox)
	if err != nil {
		return
	}
	tmp := t.outboxPath + ".tmp"
	if os.WriteFile(tmp, raw, 0o600) == nil {
		_ = os.Rename(tmp, t.outboxPath)
	}
}

func (t *HTTPTransport) OutboxCount() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.outbox)
}

func (t *HTTPTransport) FlushOutbox(ctx context.Context) (int, error) {
	flushed := 0
	for {
		t.mu.Lock()
		if len(t.outbox) == 0 {
			t.mu.Unlock()
			return flushed, nil
		}
		head := t.outbox[0]
		t.mu.Unlock()

		if err := t.sendRPC(ctx, head.ID, head.Method, head.Params, nil); err != nil {
			return flushed, err
		}

		t.mu.Lock()
		if len(t.outbox) > 0 && t.outbox[0].ID == head.ID {
			t.outbox = t.outbox[1:]
			t.saveOutboxLocked()
		}
		t.mu.Unlock()
		flushed++
	}
}

func (t *HTTPTransport) sendRPC(ctx context.Context, id, method string, params map[string]any, out any) error {
	payload := RPCRequest{
		ID:               id,
		Method:           method,
		Params:           params,
		ClientMutationID: id,
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.baseURL+"/rpc", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if t.token != "" {
		req.Header.Set("Authorization", "Bearer "+t.token)
	}
	resp, err := t.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	var rpcResp RPCResponse
	if err := json.Unmarshal(raw, &rpcResp); err != nil {
		if resp.StatusCode >= 400 {
			return &RPCRejectedError{Status: resp.StatusCode, Message: fmt.Sprintf("HTTP %d", resp.StatusCode)}
		}
		return err
	}
	if resp.StatusCode >= 400 || !rpcResp.OK {
		code, msg := "RPC_ERROR", fmt.Sprintf("RPC 失败（HTTP %d）", resp.StatusCode)
		if rpcResp.Error != nil {
			code = rpcResp.Error.Code
			msg = rpcResp.Error.Message
		}
		return &RPCRejectedError{Status: resp.StatusCode, Code: code, Message: msg}
	}
	if out != nil && len(rpcResp.Result) > 0 {
		return json.Unmarshal(rpcResp.Result, out)
	}
	return nil
}

// ErrQueuedOffline 表示网络中断且幂等写操作已暂存进本地 Outbox。
var ErrQueuedOffline = errors.New("网络离线，操作已暂存本地队列等待重连补发")

func (t *HTTPTransport) Call(ctx context.Context, method string, params map[string]any, out any) error {
	id := fmt.Sprintf("r-%d-%d", time.Now().UnixMilli(), t.seq.Add(1))
	err := t.sendRPC(ctx, id, method, params, out)
	if err == nil {
		return nil
	}
	var rejected *RPCRejectedError
	if errors.As(err, &rejected) {
		return err
	}
	if mutatingMethods[method] {
		t.mu.Lock()
		t.outbox = append(t.outbox, QueuedMutation{
			ID:        id,
			Method:    method,
			Params:    params,
			CreatedAt: time.Now().UnixMilli(),
		})
		t.saveOutboxLocked()
		t.mu.Unlock()
		return ErrQueuedOffline
	}
	return err
}

func (t *HTTPTransport) WatchProject(projectID string) {
	t.mu.Lock()
	prev := t.watchedProject
	t.watchedProject = projectID
	ws := t.activeWS
	t.mu.Unlock()

	if ws == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if prev != "" && prev != projectID {
		_ = writeWSJSON(ctx, ws, map[string]any{"type": "unwatch.focus", "projectId": prev})
	}
	if projectID != "" {
		_ = writeWSJSON(ctx, ws, map[string]any{"type": "watch.focus", "projectId": projectID})
	}
}

func (t *HTTPTransport) SteerProject(projectID, text string) {
	t.mu.Lock()
	ws := t.activeWS
	t.mu.Unlock()
	if ws == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = writeWSJSON(ctx, ws, map[string]any{
		"type":      "steer",
		"projectId": projectID,
		"focusId":   "root",
		"text":      text,
	})
}

func (t *HTTPTransport) Subscribe(handlers SubscribeHandlers) func() {
	ctx, cancel := context.WithCancel(context.Background())
	go t.wsLoop(ctx, handlers)
	return cancel
}

func (t *HTTPTransport) wsURL() string {
	wsBase := strings.Replace(t.baseURL, "https://", "wss://", 1)
	wsBase = strings.Replace(wsBase, "http://", "ws://", 1)
	if t.token != "" {
		return wsBase + "/ws?token=" + url.QueryEscape(t.token)
	}
	return wsBase + "/ws"
}

func (t *HTTPTransport) wsLoop(ctx context.Context, handlers SubscribeHandlers) {
	attempt := 0
	for {
		if ctx.Err() != nil {
			return
		}
		conn, _, err := websocket.Dial(ctx, t.wsURL(), nil)
		if err != nil {
			if handlers.OnConnectionChange != nil {
				handlers.OnConnectionChange(false)
			}
			delay := min(30*time.Second, time.Second<<min(attempt, 5))
			attempt++
			select {
			case <-ctx.Done():
				return
			case <-time.After(delay):
				continue
			}
		}

		attempt = 0
		t.mu.Lock()
		t.activeWS = conn
		lastEv, lastBb, watched := t.lastEventSeq, t.lastBbSeq, t.watchedProject
		t.mu.Unlock()

		if handlers.OnConnectionChange != nil {
			handlers.OnConnectionChange(true)
		}
		_ = writeWSJSON(ctx, conn, map[string]any{
			"type":         "hello",
			"lastEventSeq": lastEv,
			"lastBbSeq":    lastBb,
			"deviceId":     "pipa-mygo-desktop",
		})
		if watched != "" {
			_ = writeWSJSON(ctx, conn, map[string]any{"type": "watch.focus", "projectId": watched})
		}

		go func() {
			if n, err := t.FlushOutbox(ctx); err == nil && n > 0 && handlers.OnDelta != nil {
				handlers.OnDelta("outbox.flushed")
			}
		}()

		for {
			_, raw, err := conn.Read(ctx)
			if err != nil {
				break
			}
			var frame ServerFrame
			if json.Unmarshal(raw, &frame) != nil {
				continue
			}
			t.mu.Lock()
			if frame.HeadEventSeq > t.lastEventSeq {
				t.lastEventSeq = frame.HeadEventSeq
			}
			if frame.HeadBbSeq > t.lastBbSeq {
				t.lastBbSeq = frame.HeadBbSeq
			}
			t.mu.Unlock()

			switch frame.Type {
			case "focus.stream":
				if frame.ProjectID != "" && frame.Chunk != nil && handlers.OnStream != nil {
					handlers.OnStream(frame.ProjectID, *frame.Chunk)
				}
			case "notification":
				if frame.Notification != nil && handlers.OnNotification != nil {
					handlers.OnNotification(*frame.Notification)
				}
			case "delta.bb", "delta.events", "gate.created", "gate.resolved":
				if handlers.OnDelta != nil {
					handlers.OnDelta(frame.Type)
				}
			}
		}

		_ = conn.CloseNow()
		t.mu.Lock()
		if t.activeWS == conn {
			t.activeWS = nil
		}
		t.mu.Unlock()
		if handlers.OnConnectionChange != nil {
			handlers.OnConnectionChange(false)
		}
	}
}

func writeWSJSON(ctx context.Context, conn *websocket.Conn, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return conn.Write(ctx, websocket.MessageText, raw)
}
