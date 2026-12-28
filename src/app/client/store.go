package client

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"
)

// Store 保存全部 Pipa v2 桌面端状态，支持后台协程异步更新并触发 UI 重绘。
type Store struct {
	mu        sync.RWMutex
	transport Transport
	stopWS    func()
	onNotify  func()
	onToast   func(kind, msg string)

	EndpointURL string
	AuthToken   string
	ConnStatus  string // connecting | connected | error
	ConnError   string
	OutboxCount int

	HeadBbSeq  int64
	ServerInfo *ServerSettingsInfo
	LLMConfig  LlmConfigSnapshot
	ProbeRes   *LlmProbeResult
	Probing    bool

	Projects          []Project
	Gates             []ActionGate
	ResolvedGates     []ActionGate
	Schedules         []Schedule
	SelectedProjectID string
	Messages          []ChatMessage
	Tasks             []Task

	FocusState    string // idle | running | waiting_gate | done | aborted
	StreamingText string
	ThinkingText  string
	ActiveTool    string

	BbQuery       string
	BbHits        []BbSearchHit
	ActiveBbEntry *BbEntry
	ActiveBbLinks []string

	LiveState       LiveSessionState
	TakeoverActive  bool
	RecordingTeach  bool
	ActiveTeachURI  string
	TeachStepLabels []string
}

func NewStore(tr Transport) *Store {
	if tr == nil {
		tr = NewHTTPTransport("http://127.0.0.1:7421", "")
	}
	return &Store{
		transport:         tr,
		EndpointURL:       "http://127.0.0.1:7421",
		ConnStatus:        "connecting",
		SelectedProjectID: "personal-ops",
		FocusState:        "idle",
		LiveState: LiveSessionState{
			Available: false,
			SandboxID: "personal-ops",
			Mode:      "unconfigured",
		},
	}
}

func (s *Store) SetCallbacks(onNotify func(), onToast func(kind, msg string)) {
	s.mu.Lock()
	s.onNotify = onNotify
	s.onToast = onToast
	s.mu.Unlock()
}

func (s *Store) emitNotify() {
	s.mu.RLock()
	fn := s.onNotify
	s.mu.RUnlock()
	if fn != nil {
		fn()
	}
}

func (s *Store) emitToast(kind, msg string) {
	s.mu.RLock()
	fn := s.onToast
	s.mu.RUnlock()
	if fn != nil {
		fn(kind, msg)
	}
}

func (s *Store) Read(fn func(st *Store)) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	fn(s)
}

func (s *Store) Bootstrap(ctx context.Context) {
	s.mu.Lock()
	if s.stopWS != nil {
		s.stopWS()
		s.stopWS = nil
	}
	tr := s.transport
	s.mu.Unlock()

	stop := tr.Subscribe(SubscribeHandlers{
		OnDelta: func(string) {
			go func() {
				c, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				s.RefreshNow(c)
			}()
		},
		OnStream: func(projectID string, chunk FocusStreamChunk) {
			s.handleStream(projectID, chunk)
		},
		OnNotification: func(n PushNotification) {
			kind := "info"
			if n.Urgency == "critical" {
				kind = "warning"
			}
			s.emitToast(kind, n.Title+" · "+n.Body)
		},
		OnConnectionChange: func(ok bool) {
			s.mu.Lock()
			if ok {
				s.ConnStatus = "connected"
				s.ConnError = ""
			}
			s.mu.Unlock()
			s.emitNotify()
		},
	})

	s.mu.Lock()
	s.stopWS = stop
	s.mu.Unlock()

	s.RefreshNow(ctx)
	s.mu.RLock()
	pid := s.SelectedProjectID
	s.mu.RUnlock()
	s.SelectProject(ctx, pid)
	s.SearchBlackboard(ctx, "")
	s.RefreshLive(ctx)
}

func (s *Store) Close() {
	s.mu.Lock()
	stop := s.stopWS
	s.stopWS = nil
	s.mu.Unlock()
	if stop != nil {
		stop()
	}
}

func (s *Store) Reconnect(ctx context.Context, endpoint, token string) {
	clean := strings.TrimRight(strings.TrimSpace(endpoint), "/")
	if clean == "" {
		return
	}
	s.mu.Lock()
	s.EndpointURL = clean
	s.AuthToken = strings.TrimSpace(token)
	s.ConnStatus = "connecting"
	s.ConnError = ""
	s.transport = NewHTTPTransport(clean, s.AuthToken)
	s.mu.Unlock()
	s.emitNotify()

	s.Bootstrap(ctx)
	s.mu.RLock()
	ok := s.ConnStatus == "connected"
	errMsg := s.ConnError
	s.mu.RUnlock()
	if ok {
		s.emitToast("success", "已连接到 "+clean)
	} else {
		s.emitToast("error", "连接失败："+errMsg)
	}
}

func (s *Store) RefreshNow(ctx context.Context) {
	s.mu.RLock()
	tr := s.transport
	s.mu.RUnlock()

	var snap NowSnapshot
	if err := tr.Call(ctx, "now.snapshot", nil, &snap); err != nil {
		s.mu.Lock()
		s.ConnStatus = "error"
		s.ConnError = err.Error()
		s.OutboxCount = tr.OutboxCount()
		s.mu.Unlock()
		s.emitNotify()
		return
	}

	var info ServerSettingsInfo
	var llmSnap LlmConfigSnapshot
	hasInfo := tr.Call(ctx, "settings.info", nil, &info) == nil
	hasLLM := tr.Call(ctx, "llm.list", nil, &llmSnap) == nil

	s.mu.Lock()
	s.ConnStatus = "connected"
	s.ConnError = ""
	s.HeadBbSeq = snap.HeadBbSeq
	s.Projects = snap.Projects
	s.Gates = snap.Gates
	s.Schedules = snap.ActiveSchedules
	s.OutboxCount = tr.OutboxCount()
	if hasInfo {
		cp := info
		s.ServerInfo = &cp
	}
	if hasLLM {
		s.LLMConfig = llmSnap
	}
	if len(snap.Projects) > 0 {
		found := false
		for _, p := range snap.Projects {
			if p.ID == s.SelectedProjectID {
				found = true
				break
			}
		}
		if !found {
			s.SelectedProjectID = snap.Projects[0].ID
		}
	}
	s.mu.Unlock()
	s.emitNotify()
}

func (s *Store) SelectProject(ctx context.Context, projectID string) {
	if projectID == "" {
		return
	}
	s.mu.Lock()
	s.SelectedProjectID = projectID
	s.StreamingText = ""
	s.ThinkingText = ""
	s.ActiveTool = ""
	s.FocusState = "idle"
	tr := s.transport
	s.mu.Unlock()

	tr.WatchProject(projectID)

	var msgWrap struct {
		Messages []ChatMessage `json:"messages"`
	}
	var tasks []Task
	_ = tr.Call(ctx, "projects.messages", map[string]any{"projectId": projectID}, &msgWrap)
	_ = tr.Call(ctx, "tasks.list", map[string]any{"projectId": projectID}, &tasks)

	s.mu.Lock()
	if s.SelectedProjectID == projectID {
		s.Messages = msgWrap.Messages
		s.Tasks = tasks
	}
	s.mu.Unlock()
	s.emitNotify()
}

func (s *Store) SendToProject(ctx context.Context, projectID, text string) error {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return nil
	}
	s.mu.RLock()
	tr := s.transport
	running := s.FocusState == "running" && s.SelectedProjectID == projectID
	s.mu.RUnlock()

	if running {
		tr.SteerProject(projectID, trimmed)
		s.emitToast("info", "已发送中途纠偏指令")
		return nil
	}

	err := tr.Call(ctx, "projects.send", map[string]any{
		"projectId": projectID,
		"text":      trimmed,
		"mode":      "queue",
		"wait":      true,
	}, nil)
	if errors.Is(err, ErrQueuedOffline) {
		s.mu.Lock()
		s.OutboxCount = tr.OutboxCount()
		s.mu.Unlock()
		s.emitToast("warning", err.Error())
		s.emitNotify()
		return nil
	}
	if err != nil {
		s.emitToast("error", err.Error())
		return err
	}
	s.SelectProject(ctx, projectID)
	s.RefreshNow(ctx)
	return nil
}

func (s *Store) CreateProject(ctx context.Context, title string) (*Project, error) {
	trimmed := strings.TrimSpace(title)
	if trimmed == "" {
		return nil, nil
	}
	s.mu.RLock()
	tr := s.transport
	s.mu.RUnlock()

	var created Project
	if err := tr.Call(ctx, "projects.create", map[string]any{"title": trimmed}, &created); err != nil {
		s.emitToast("error", err.Error())
		return nil, err
	}
	s.RefreshNow(ctx)
	s.SelectProject(ctx, created.ID)
	s.emitToast("success", "已新建项目："+created.Title)
	return &created, nil
}

func (s *Store) CreateTask(ctx context.Context, projectID, title string) error {
	trimmed := strings.TrimSpace(title)
	if trimmed == "" {
		return nil
	}
	s.mu.RLock()
	tr := s.transport
	s.mu.RUnlock()

	if err := tr.Call(ctx, "tasks.create", map[string]any{"projectId": projectID, "title": trimmed}, nil); err != nil {
		s.emitToast("error", err.Error())
		return err
	}
	s.SelectProject(ctx, projectID)
	return nil
}

func (s *Store) ToggleTaskDone(ctx context.Context, task Task) error {
	next := "done"
	if task.Status == "done" {
		next = "open"
	}
	s.mu.RLock()
	tr := s.transport
	s.mu.RUnlock()

	if err := tr.Call(ctx, "tasks.update", map[string]any{"id": task.ID, "status": next}, nil); err != nil {
		s.emitToast("error", err.Error())
		return err
	}
	s.SelectProject(ctx, task.ProjectID)
	return nil
}

func (s *Store) ResolveGate(ctx context.Context, gate ActionGate, decision string) error {
	s.mu.RLock()
	tr := s.transport
	s.mu.RUnlock()

	err := tr.Call(ctx, "gates.resolve", map[string]any{
		"gateId":      gate.ID,
		"payloadHash": gate.PayloadHash,
		"decision":    decision,
	}, nil)
	if err != nil {
		s.emitToast("error", err.Error())
		return err
	}
	s.mu.Lock()
	resolved := gate
	resolved.Status = decision
	s.ResolvedGates = append([]ActionGate{resolved}, s.ResolvedGates...)
	if len(s.ResolvedGates) > 6 {
		s.ResolvedGates = s.ResolvedGates[:6]
	}
	s.mu.Unlock()

	s.RefreshNow(ctx)
	if decision == "approved" {
		s.emitToast("success", "已校验哈希并批准："+gate.Title)
	} else {
		s.emitToast("info", "已拒绝："+gate.Title)
	}
	return nil
}

func (s *Store) CreateSchedule(ctx context.Context, projectID, title, expr, startAt, endAt, wakePrompt string) error {
	if strings.TrimSpace(title) == "" {
		return nil
	}
	if strings.TrimSpace(expr) == "" {
		expr = "1h"
	}
	if strings.TrimSpace(wakePrompt) == "" {
		wakePrompt = title
	}
	spec := map[string]any{
		"title":      strings.TrimSpace(title),
		"kind":       "every",
		"expr":       strings.TrimSpace(expr),
		"timezone":   "Asia/Shanghai",
		"wakePrompt": strings.TrimSpace(wakePrompt),
	}
	if strings.TrimSpace(startAt) != "" {
		spec["startAt"] = strings.TrimSpace(startAt)
	}
	if strings.TrimSpace(endAt) != "" {
		spec["endAt"] = strings.TrimSpace(endAt)
	}
	s.mu.RLock()
	tr := s.transport
	s.mu.RUnlock()

	if err := tr.Call(ctx, "schedules.create", map[string]any{"projectId": projectID, "spec": spec}, nil); err != nil {
		s.emitToast("error", err.Error())
		return err
	}
	s.RefreshNow(ctx)
	s.emitToast("success", "已创建定时日程："+title)
	return nil
}

func (s *Store) ToggleSchedule(ctx context.Context, sched Schedule) error {
	pid := "personal-ops"
	if strings.HasPrefix(sched.Target, "project:") {
		pid = strings.TrimPrefix(sched.Target, "project:")
	}
	next := "paused"
	if sched.Status != "active" {
		next = "active"
	}
	s.mu.RLock()
	tr := s.transport
	s.mu.RUnlock()

	if err := tr.Call(ctx, "schedules.toggle", map[string]any{
		"projectId": pid,
		"id":        sched.ID,
		"status":    next,
	}, nil); err != nil {
		s.emitToast("error", err.Error())
		return err
	}
	s.RefreshNow(ctx)
	return nil
}

func (s *Store) RunScheduleNow(ctx context.Context, sched Schedule) error {
	pid := "personal-ops"
	if strings.HasPrefix(sched.Target, "project:") {
		pid = strings.TrimPrefix(sched.Target, "project:")
	}
	s.mu.RLock()
	tr := s.transport
	s.mu.RUnlock()

	if err := tr.Call(ctx, "schedules.runNow", map[string]any{"projectId": pid, "id": sched.ID}, nil); err != nil {
		s.emitToast("error", err.Error())
		return err
	}
	s.RefreshNow(ctx)
	s.emitToast("success", "已触发试跑："+sched.Title)
	return nil
}

func (s *Store) SearchBlackboard(ctx context.Context, query string) {
	s.mu.Lock()
	s.BbQuery = query
	tr := s.transport
	hasActive := s.ActiveBbEntry != nil
	s.mu.Unlock()

	var hits []BbSearchHit
	if err := tr.Call(ctx, "bb.search", map[string]any{"query": query}, &hits); err != nil {
		return
	}
	s.mu.Lock()
	s.BbHits = hits
	s.mu.Unlock()
	if len(hits) > 0 && !hasActive {
		s.OpenBlackboardEntry(ctx, hits[0].URI)
		return
	}
	s.emitNotify()
}

func (s *Store) OpenBlackboardEntry(ctx context.Context, uri string) {
	s.mu.RLock()
	tr := s.transport
	s.mu.RUnlock()

	var res BbGetResult
	if err := tr.Call(ctx, "bb.get", map[string]any{"uri": uri}, &res); err != nil || res.Entry == nil {
		return
	}
	s.mu.Lock()
	s.ActiveBbEntry = res.Entry
	s.ActiveBbLinks = res.Backlinks
	s.mu.Unlock()
	s.emitNotify()
}

func (s *Store) SaveBlackboardEntry(ctx context.Context, body string) error {
	s.mu.RLock()
	cur := s.ActiveBbEntry
	tr := s.transport
	q := s.BbQuery
	s.mu.RUnlock()
	if cur == nil {
		return nil
	}
	var res BbPutResult
	err := tr.Call(ctx, "bb.put", map[string]any{
		"uri":         cur.URI,
		"title":       cur.Title,
		"body":        body,
		"tags":        cur.Tags,
		"expectedRev": cur.Rev,
	}, &res)
	if err != nil {
		s.emitToast("error", err.Error())
		return err
	}
	if res.OK && res.Entry != nil {
		s.mu.Lock()
		s.ActiveBbEntry = res.Entry
		s.mu.Unlock()
		s.SearchBlackboard(ctx, q)
		s.emitToast("success", "CAS 保存成功")
	}
	return nil
}

func (s *Store) RefreshLive(ctx context.Context) {
	s.mu.RLock()
	tr := s.transport
	pid := s.SelectedProjectID
	s.mu.RUnlock()

	var state LiveSessionState
	if err := tr.Call(ctx, "live.session", map[string]any{"sandboxId": pid}, &state); err != nil {
		return
	}
	s.mu.Lock()
	s.LiveState = state
	s.mu.Unlock()
	s.emitNotify()
}

func (s *Store) ToggleTeachRecording(ctx context.Context) {
	s.mu.RLock()
	tr := s.transport
	rec := s.RecordingTeach
	uri := s.ActiveTeachURI
	pid := s.SelectedProjectID
	s.mu.RUnlock()

	if !rec {
		var res struct {
			TraceURI string `json:"traceUri"`
		}
		if err := tr.Call(ctx, "teach.start", map[string]any{
			"title":     "示教自动化技能",
			"projectId": pid,
		}, &res); err != nil {
			s.emitToast("error", err.Error())
			return
		}
		s.mu.Lock()
		s.RecordingTeach = true
		s.TakeoverActive = false
		s.ActiveTeachURI = res.TraceURI
		s.TeachStepLabels = []string{"开始录制操作轨迹：" + res.TraceURI}
		s.mu.Unlock()
		s.emitToast("info", "已开始录制 Teach-a-Task 操作轨迹")
		s.emitNotify()
		return
	}

	s.mu.Lock()
	s.RecordingTeach = false
	s.ActiveTeachURI = ""
	s.mu.Unlock()
	if uri != "" {
		var res struct {
			SkillURI string `json:"skillUri"`
		}
		if err := tr.Call(ctx, "teach.finish", map[string]any{
			"traceUri":  uri,
			"title":     "示教自动化技能",
			"projectId": pid,
		}, &res); err == nil {
			s.SearchBlackboard(ctx, "")
			s.emitToast("success", "已沉淀技能："+res.SkillURI)
		}
	}
	s.emitNotify()
}

func (s *Store) SaveLLMProvider(ctx context.Context, input LlmProviderUpsertInput) error {
	s.mu.RLock()
	tr := s.transport
	s.mu.RUnlock()

	params := map[string]any{
		"name":         input.Name,
		"protocol":     input.Protocol,
		"baseUrl":      input.BaseURL,
		"authMode":     "api_key",
		"models":       input.Models,
		"defaultModel": input.DefaultModel,
		"setAsDefault": true,
	}
	if input.ID != "" {
		params["id"] = input.ID
	}
	if input.APIKey != "" {
		params["apiKey"] = input.APIKey
	}

	var snap LlmConfigSnapshot
	if err := tr.Call(ctx, "llm.upsert", params, &snap); err != nil {
		s.emitToast("error", err.Error())
		return err
	}
	s.mu.Lock()
	s.LLMConfig = snap
	s.mu.Unlock()
	s.RefreshNow(ctx)
	s.emitToast("success", "已保存并启用模型："+input.Name)
	return nil
}

func (s *Store) TestLLMProvider(ctx context.Context, protocol, baseURL, apiKey, model string) {
	s.mu.Lock()
	s.Probing = true
	s.ProbeRes = nil
	tr := s.transport
	s.mu.Unlock()
	s.emitNotify()

	var res LlmProbeResult
	err := tr.Call(ctx, "llm.test", map[string]any{
		"protocol": protocol,
		"baseUrl":  baseURL,
		"apiKey":   apiKey,
		"model":    model,
	}, &res)
	s.mu.Lock()
	s.Probing = false
	if err != nil {
		s.ProbeRes = &LlmProbeResult{OK: false, Message: err.Error()}
	} else {
		s.ProbeRes = &res
	}
	s.mu.Unlock()
	s.emitNotify()
}

func (s *Store) SetDefaultLLMProvider(ctx context.Context, providerID string) {
	s.mu.RLock()
	tr := s.transport
	s.mu.RUnlock()
	var snap LlmConfigSnapshot
	if err := tr.Call(ctx, "llm.setDefault", map[string]any{"providerId": providerID}, &snap); err == nil {
		s.mu.Lock()
		s.LLMConfig = snap
		s.mu.Unlock()
		s.RefreshNow(ctx)
		s.emitToast("success", "已切换默认模型")
	}
}

func (s *Store) DeleteLLMProvider(ctx context.Context, id string) {
	s.mu.RLock()
	tr := s.transport
	s.mu.RUnlock()
	var snap LlmConfigSnapshot
	if err := tr.Call(ctx, "llm.delete", map[string]any{"id": id}, &snap); err == nil {
		s.mu.Lock()
		s.LLMConfig = snap
		s.mu.Unlock()
		s.RefreshNow(ctx)
		s.emitToast("info", "已移除模型配置")
	}
}

func (s *Store) FlushOutboxNow(ctx context.Context) {
	s.mu.RLock()
	tr := s.transport
	s.mu.RUnlock()
	n, err := tr.FlushOutbox(ctx)
	s.mu.Lock()
	s.OutboxCount = tr.OutboxCount()
	s.mu.Unlock()
	if err != nil {
		s.emitToast("error", "补发失败："+err.Error())
	} else if n > 0 {
		s.RefreshNow(ctx)
		s.emitToast("success", "已补发离线队列")
	} else {
		s.emitToast("info", "当前无待补发队列")
	}
	s.emitNotify()
}

func (s *Store) handleStream(projectID string, chunk FocusStreamChunk) {
	s.mu.Lock()
	if projectID != s.SelectedProjectID {
		s.mu.Unlock()
		return
	}
	refreshDone := false
	switch chunk.Kind {
	case "text_delta":
		s.StreamingText += chunk.Text
	case "thinking_delta":
		s.ThinkingText += chunk.Text
	case "tool_start":
		if chunk.Summary != "" {
			s.ActiveTool = chunk.Summary
		} else {
			s.ActiveTool = chunk.Tool
		}
	case "tool_end":
		s.ActiveTool = ""
	case "state":
		s.FocusState = chunk.State
		if chunk.State == "done" || chunk.State == "idle" || chunk.State == "aborted" {
			s.ActiveTool = ""
			if chunk.State == "done" {
				s.StreamingText = ""
				s.ThinkingText = ""
				refreshDone = true
			}
		}
	}
	s.mu.Unlock()
	s.emitNotify()
	if refreshDone {
		go func() {
			c, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			s.SelectProject(c, projectID)
		}()
	}
}
