package client

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
)

func TestHTTPTransport_401NotQueuedAndOfflineOutboxPersists(t *testing.T) {
	dir := t.TempDir()
	outboxFile := filepath.Join(dir, "outbox.json")

	// 1. 401 鉴权失败绝不能进入离线 Outbox
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer good-secret" {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(RPCResponse{
				OK:    false,
				Error: &RPCError{Code: "UNAUTHORIZED", Message: "无效鉴权令牌"},
			})
			return
		}
		var req RPCRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(RPCResponse{
			ID:     req.ID,
			OK:     true,
			Result: json.RawMessage(`{"ok":true}`),
		})
	}))

	bad := NewHTTPTransport(srv.URL, "wrong-secret", HTTPTransportOptions{OutboxPath: outboxFile})
	err := bad.Call(context.Background(), "projects.create", map[string]any{"title": "不应入队"}, nil)
	var rejected *RPCRejectedError
	if !errors.As(err, &rejected) || rejected.Status != http.StatusUnauthorized {
		t.Fatalf("期望 401 RPCRejectedError，实际得到: %v", err)
	}
	if bad.OutboxCount() != 0 {
		t.Fatalf("401 错误不得入队，当前 outbox=%d", bad.OutboxCount())
	}

	// 2. 服务端关闭后，幂等写操作落盘进 Outbox；重建客户端仍能加载并补发
	endpoint := srv.URL
	srv.Close()

	offline := NewHTTPTransport(endpoint, "good-secret", HTTPTransportOptions{OutboxPath: outboxFile})
	err = offline.Call(context.Background(), "projects.send", map[string]any{
		"projectId": "personal-ops",
		"text":      "隔夜盯盘指令",
	}, nil)
	if !errors.Is(err, ErrQueuedOffline) {
		t.Fatalf("断网写操作应返回 ErrQueuedOffline，实际: %v", err)
	}
	if offline.OutboxCount() != 1 {
		t.Fatalf("期望 outbox=1，实际 %d", offline.OutboxCount())
	}

	// 模拟客户端重启后重新加载本地 Outbox 文件并补发到新服务端
	received := 0
	srv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received++
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(RPCResponse{ID: "1", OK: true, Result: json.RawMessage(`{"ok":true}`)})
	}))
	defer srv2.Close()

	restarted := NewHTTPTransport(srv2.URL, "good-secret", HTTPTransportOptions{OutboxPath: outboxFile})
	if restarted.OutboxCount() != 1 {
		t.Fatalf("客户端重启后应恢复 1 条 outbox，实际 %d", restarted.OutboxCount())
	}
	n, err := restarted.FlushOutbox(context.Background())
	if err != nil || n != 1 || received != 1 || restarted.OutboxCount() != 0 {
		t.Fatalf("补发异常: flushed=%d received=%d left=%d err=%v", n, received, restarted.OutboxCount(), err)
	}
}

func TestStoreWithFixtureTransportEndToEnd(t *testing.T) {
	ctx := context.Background()
	st := NewStore(NewFixtureTransport())
	st.Bootstrap(ctx)
	defer st.Close()

	var projCount, gateCount, schedCount, hitCount int
	st.Read(func(s *Store) {
		projCount = len(s.Projects)
		gateCount = len(s.Gates)
		schedCount = len(s.Schedules)
		hitCount = len(s.BbHits)
	})
	if projCount < 2 || gateCount != 1 || schedCount != 1 || hitCount < 2 {
		t.Fatalf("快照加载异常: proj=%d gate=%d sched=%d bb=%d", projCount, gateCount, schedCount, hitCount)
	}

	// 审批待决项 -> 待决清零、已处理归档增加
	var gate ActionGate
	st.Read(func(s *Store) { gate = s.Gates[0] })
	if err := st.ResolveGate(ctx, gate, "approved"); err != nil {
		t.Fatalf("审批失败: %v", err)
	}
	st.Read(func(s *Store) {
		if len(s.Gates) != 0 || len(s.ResolvedGates) != 1 {
			t.Fatalf("审批后状态不对: pending=%d resolved=%d", len(s.Gates), len(s.ResolvedGates))
		}
	})

	// 发送消息与新建日程
	if err := st.SendToProject(ctx, "personal-ops", "检查明天会议"); err != nil {
		t.Fatalf("发送失败: %v", err)
	}
	if err := st.CreateSchedule(ctx, "personal-ops", "每两小时巡检", "2h", "", "", "巡检"); err != nil {
		t.Fatalf("建日程失败: %v", err)
	}
	st.Read(func(s *Store) {
		if len(s.Schedules) != 2 {
			t.Fatalf("期望 2 条日程，实际 %d", len(s.Schedules))
		}
	})
}
