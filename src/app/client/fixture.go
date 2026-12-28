package client

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"
)

// FixtureTransport 零网络确定性测试夹具，供无头 UI 验收与离线预览使用。
type FixtureTransport struct {
	mu        sync.Mutex
	bbSeq     int64
	projects  []Project
	tasks     []Task
	gates     []ActionGate
	schedules []Schedule
	entries   map[string]BbEntry
	messages  map[string][]ChatMessage
	providers []LlmProviderProfile
	onStream  func(projectID string, chunk FocusStreamChunk)
}

func NewFixtureTransport() *FixtureTransport {
	tStart := time.Date(2026, 12, 12, 3, 0, 0, 0, time.FixedZone("CST", 8*3600)).UnixMilli()
	tEnd := time.Date(2026, 12, 12, 10, 0, 0, 0, time.FixedZone("CST", 8*3600)).UnixMilli()
	return &FixtureTransport{
		bbSeq: 412,
		projects: []Project{
			{
				ID:         "personal-ops",
				Slug:       "personal-ops",
				Title:      "Personal Ops",
				Status:     "active",
				CharterURI: "bb://plans/personal-ops.md",
				PulseText:  "已排定明晨 03:00–10:00 BTC 每小时监控（8 次固定刻度），常规波动静默写黑板，跌超 5% 破窗强推。",
				UpdatedAt:  1797000000000,
			},
			{
				ID:         "tokyo-trip",
				Slug:       "tokyo-trip",
				Title:      "东京出差筹备",
				Status:     "active",
				CharterURI: "bb://plans/tokyo-trip.md",
				PulseText:  "已锁定 NH962 羽田航班与新宿希尔顿方案，待你批准 1 封确认函并接管 1 次 2FA 验证。",
				UpdatedAt:  1797000001000,
			},
		},
		tasks: []Task{
			{
				ID:        "t-btc",
				ProjectID: "personal-ops",
				Title:     "BTC 03:00–10:00 整点监控",
				Status:    "running",
				DocURI:    "bb://knowledge/btc-watch-2026-12-12.md",
				UpdatedAt: 1797000001000,
			},
			{
				ID:        "t-nh962",
				ProjectID: "tokyo-trip",
				Title:     "发送新宿希尔顿延迟入住确认函",
				Status:    "waiting",
				DocURI:    "bb://knowledge/flight-nh962.md",
				UpdatedAt: 1797000001000,
			},
		},
		gates: []ActionGate{
			{
				ID:          "gate-mail-1",
				ProjectID:   "tokyo-trip",
				FocusID:     "root",
				Kind:        "approve",
				Title:       "send_email · 新宿希尔顿延迟入住确认函",
				Preview:     "收件人 concierge@hilton-shinjuku.example · 告知 NH962 航班抵港后于 22:30 办理入住",
				PayloadHash: "sha256:8f3c...9a21",
				Status:      "pending",
				CreatedAt:   1797000002000,
			},
		},
		schedules: []Schedule{
			{
				ID:         "sched-btc",
				Target:     "project:personal-ops",
				Title:      "夜间每小时监控 BTC 走势并收官复盘",
				Kind:       "every",
				Expr:       "1h",
				Timezone:   "Asia/Shanghai",
				StartAt:    &tStart,
				EndAt:      &tEnd,
				RunsCount:  0,
				NextFireAt: &tStart,
				ScriptURI:  "bb://skills/btc-precheck.js",
				WakePrompt: "抓取 BTC 走势写黑板，单小时暴跌超 5% 强推，10:00 完整复盘",
				Status:     "active",
			},
		},
		entries: map[string]BbEntry{
			"bb://knowledge/btc-watch-2026-12-12.md": {
				URI:       "bb://knowledge/btc-watch-2026-12-12.md",
				Title:     "BTC 夜间监控日志 (2026-12-12)",
				Body:      "# BTC 夜间监控日志\n\n关联项目：[[plans/personal-ops]]\n\n## 触发策略\n- 固定整点网格：03:00 – 10:00 Asia/Shanghai（共 8 次）\n- 单小时波动 > 5% 触发 critical 强推叫醒\n\n> [!pipa] 如果早上 8 点前跌破 $92,000，顺便查一下期权隐含波动率。",
				Tags:      []string{"crypto", "watch"},
				Rev:       3,
				BbSeq:     412,
				UpdatedBy: "focus:lead",
				UpdatedAt: 1797000002000,
			},
			"bb://knowledge/flight-nh962.md": {
				URI:       "bb://knowledge/flight-nh962.md",
				Title:     "NH962 航班与羽田交通衔接",
				Body:      "# ANA NH962 航班记录\n\n- 出发 09:30 PEK → 13:40 HND\n- 关联宪章：[[plans/tokyo-trip]]",
				Tags:      []string{"travel", "flight"},
				Rev:       2,
				BbSeq:     409,
				UpdatedBy: "focus:worker-2",
				UpdatedAt: 1797000001000,
			},
		},
		messages: map[string][]ChatMessage{
			"personal-ops": {
				{ID: "m-1", Role: "user", Text: "今晚3点开始到明早10点，每小时监控btc走势并汇报", CreatedAt: 1797000000000},
				{ID: "m-2", Role: "assistant", Text: "收到！已排好明晨 **03:00–10:00 共 8 次整点监控**，数据写入 `bb://knowledge/btc-watch-2026-12-12.md`。常规波动静默不吵睡眠，单小时异动超 5% 破窗强推，10:00 收官复盘。", CreatedAt: 1797000000500},
			},
			"tokyo-trip": {
				{ID: "m-3", Role: "assistant", Text: "已锁定 **ANA NH962** 与 **新宿希尔顿** 衔接方案，延迟入住确认函已挂 L2 Action Gate，批准后立即发出。", CreatedAt: 1797000001000},
			},
		},
		providers: []LlmProviderProfile{
			{
				ID:           "anthropic-default",
				Name:         "Anthropic 官方",
				Protocol:     "anthropic-messages",
				BaseURL:      "https://api.anthropic.com",
				AuthMode:     "api_key",
				HasAPIKey:    true,
				APIKeyHint:   "sk-a...demo",
				Models:       []string{"claude-sonnet-4-5", "claude-opus-4-5"},
				DefaultModel: "claude-sonnet-4-5",
				IsDefault:    true,
				UpdatedAt:    1797000000000,
			},
		},
	}
}

func (f *FixtureTransport) Subscribe(handlers SubscribeHandlers) func() {
	f.mu.Lock()
	f.onStream = handlers.OnStream
	f.mu.Unlock()
	if handlers.OnConnectionChange != nil {
		handlers.OnConnectionChange(true)
	}
	return func() {
		f.mu.Lock()
		f.onStream = nil
		f.mu.Unlock()
	}
}

func (f *FixtureTransport) WatchProject(string)          {}
func (f *FixtureTransport) SteerProject(string, string)  {}
func (f *FixtureTransport) OutboxCount() int             { return 0 }
func (f *FixtureTransport) FlushOutbox(context.Context) (int, error) {
	return 0, nil
}

func decodeInto(src any, out any) error {
	if out == nil {
		return nil
	}
	raw, err := json.Marshal(src)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, out)
}

func (f *FixtureTransport) Call(_ context.Context, method string, params map[string]any, out any) error {
	f.mu.Lock()
	defer f.mu.Unlock()

	switch method {
	case "now.snapshot":
		pending := make([]ActionGate, 0, len(f.gates))
		for _, g := range f.gates {
			if g.Status == "pending" {
				pending = append(pending, g)
			}
		}
		return decodeInto(NowSnapshot{
			HeadEventSeq:    20,
			HeadBbSeq:       f.bbSeq,
			Projects:        append([]Project(nil), f.projects...),
			Gates:           pending,
			ActiveSchedules: append([]Schedule(nil), f.schedules...),
		}, out)

	case "projects.create":
		title := fmt.Sprint(params["title"])
		id := fmt.Sprintf("proj-%d", len(f.projects)+1)
		p := Project{
			ID:         id,
			Slug:       id,
			Title:      title,
			Status:     "active",
			CharterURI: "bb://plans/" + id + ".md",
			PulseText:  "项目刚立项，等待你的下一步指令。",
			UpdatedAt:  time.Now().UnixMilli(),
		}
		f.projects = append([]Project{p}, f.projects...)
		f.messages[id] = []ChatMessage{}
		return decodeInto(p, out)

	case "projects.messages":
		pid := fmt.Sprint(params["projectId"])
		return decodeInto(map[string]any{"messages": append([]ChatMessage(nil), f.messages[pid]...)}, out)

	case "projects.send":
		pid := fmt.Sprint(params["projectId"])
		text := fmt.Sprint(params["text"])
		reply := fmt.Sprintf("收到：「%s」。已同步写入统一黑板并安排推进。", text)
		f.messages[pid] = append(f.messages[pid],
			ChatMessage{ID: fmt.Sprintf("u-%d", time.Now().UnixNano()), Role: "user", Text: text, CreatedAt: time.Now().UnixMilli()},
			ChatMessage{ID: fmt.Sprintf("a-%d", time.Now().UnixNano()+1), Role: "assistant", Text: reply, CreatedAt: time.Now().UnixMilli() + 1},
		)
		return decodeInto(map[string]any{"ok": true}, out)

	case "tasks.list":
		pid, _ := params["projectId"].(string)
		res := make([]Task, 0)
		for _, t := range f.tasks {
			if pid == "" || t.ProjectID == pid {
				res = append(res, t)
			}
		}
		return decodeInto(res, out)

	case "tasks.create":
		pid := fmt.Sprint(params["projectId"])
		title := fmt.Sprint(params["title"])
		t := Task{
			ID:        fmt.Sprintf("t-%d", len(f.tasks)+1),
			ProjectID: pid,
			Title:     title,
			Status:    "open",
			DocURI:    fmt.Sprintf("bb://tasks/t-%d.md", len(f.tasks)+1),
			UpdatedAt: time.Now().UnixMilli(),
		}
		f.tasks = append([]Task{t}, f.tasks...)
		return decodeInto(t, out)

	case "tasks.update":
		id := fmt.Sprint(params["id"])
		status := fmt.Sprint(params["status"])
		for i := range f.tasks {
			if f.tasks[i].ID == id {
				f.tasks[i].Status = status
				return decodeInto(f.tasks[i], out)
			}
		}
		return nil

	case "gates.resolve":
		gid := fmt.Sprint(params["gateId"])
		decision := fmt.Sprint(params["decision"])
		for i := range f.gates {
			if f.gates[i].ID == gid {
				f.gates[i].Status = decision
				return decodeInto(map[string]any{"gate": f.gates[i]}, out)
			}
		}
		return nil

	case "schedules.create":
		spec, _ := params["spec"].(map[string]any)
		pid := fmt.Sprint(params["projectId"])
		nextFire := time.Now().Add(time.Hour).UnixMilli()
		s := Schedule{
			ID:         fmt.Sprintf("sched-%d", len(f.schedules)+1),
			Target:     "project:" + pid,
			Title:      fmt.Sprint(spec["title"]),
			Kind:       "every",
			Expr:       fmt.Sprint(spec["expr"]),
			Timezone:   "Asia/Shanghai",
			NextFireAt: &nextFire,
			WakePrompt: fmt.Sprint(spec["wakePrompt"]),
			Status:     "active",
		}
		f.schedules = append([]Schedule{s}, f.schedules...)
		return decodeInto(s, out)

	case "schedules.toggle":
		id := fmt.Sprint(params["id"])
		status := fmt.Sprint(params["status"])
		for i := range f.schedules {
			if f.schedules[i].ID == id {
				f.schedules[i].Status = status
				return decodeInto(f.schedules[i], out)
			}
		}
		return nil

	case "schedules.runNow":
		return decodeInto(map[string]any{"fired": 1}, out)

	case "bb.search":
		q := strings.ToLower(strings.TrimSpace(fmt.Sprint(params["query"])))
		hits := make([]BbSearchHit, 0, len(f.entries))
		for _, e := range f.entries {
			if q == "" || strings.Contains(strings.ToLower(e.Title), q) ||
				strings.Contains(strings.ToLower(e.Body), q) ||
				strings.Contains(strings.ToLower(e.URI), q) {
				snip := e.Body
				if len(snip) > 120 {
					snip = snip[:120]
				}
				hits = append(hits, BbSearchHit{
					URI:     e.URI,
					Title:   e.Title,
					Rev:     e.Rev,
					Tags:    e.Tags,
					Snippet: snip,
					Score:   1,
				})
			}
		}
		return decodeInto(hits, out)

	case "bb.get":
		uri := fmt.Sprint(params["uri"])
		e, ok := f.entries[uri]
		if !ok {
			return nil
		}
		return decodeInto(BbGetResult{Entry: &e, Backlinks: []string{"bb://plans/personal-ops.md"}, TotalLines: len(strings.Split(e.Body, "\n"))}, out)

	case "bb.put":
		uri := fmt.Sprint(params["uri"])
		prev := f.entries[uri]
		f.bbSeq++
		next := BbEntry{
			URI:       uri,
			Title:     fmt.Sprint(params["title"]),
			Body:      fmt.Sprint(params["body"]),
			Tags:      prev.Tags,
			Rev:       prev.Rev + 1,
			BbSeq:     f.bbSeq,
			UpdatedBy: "human",
			UpdatedAt: time.Now().UnixMilli(),
		}
		f.entries[uri] = next
		return decodeInto(BbPutResult{OK: true, Entry: &next}, out)

	case "llm.list":
		return decodeInto(f.llmSnapshotLocked(), out)

	case "llm.upsert":
		name := strings.TrimSpace(fmt.Sprint(params["name"]))
		protocol := fmt.Sprint(params["protocol"])
		baseURL := strings.TrimRight(strings.TrimSpace(fmt.Sprint(params["baseUrl"])), "/")
		defModel := strings.TrimSpace(fmt.Sprint(params["defaultModel"]))
		id, _ := params["id"].(string)
		if id == "" {
			id = fmt.Sprintf("llm-%d", len(f.providers)+1)
		}
		for i := range f.providers {
			f.providers[i].IsDefault = false
		}
		p := LlmProviderProfile{
			ID:           id,
			Name:         name,
			Protocol:     protocol,
			BaseURL:      baseURL,
			AuthMode:     "api_key",
			HasAPIKey:    true,
			APIKeyHint:   "sk-...live",
			Models:       []string{defModel},
			DefaultModel: defModel,
			IsDefault:    true,
			UpdatedAt:    time.Now().UnixMilli(),
		}
		f.providers = append([]LlmProviderProfile{p}, f.providers...)
		return decodeInto(f.llmSnapshotLocked(), out)

	case "llm.setDefault":
		pid := fmt.Sprint(params["providerId"])
		for i := range f.providers {
			f.providers[i].IsDefault = f.providers[i].ID == pid
		}
		return decodeInto(f.llmSnapshotLocked(), out)

	case "llm.delete":
		id := fmt.Sprint(params["id"])
		kept := make([]LlmProviderProfile, 0, len(f.providers))
		for _, p := range f.providers {
			if p.ID != id {
				kept = append(kept, p)
			}
		}
		if len(kept) > 0 {
			kept[0].IsDefault = true
		}
		f.providers = kept
		return decodeInto(f.llmSnapshotLocked(), out)

	case "llm.test":
		return decodeInto(LlmProbeResult{
			OK:               true,
			LatencyMs:        36,
			Message:          "连接探测成功（36ms），发现 2 个可用模型",
			DiscoveredModels: []string{"deepseek-chat", "deepseek-reasoner"},
		}, out)

	case "settings.info":
		snap := f.llmSnapshotLocked()
		return decodeInto(ServerSettingsInfo{
			Runtime:         "bun-daemon (fixture)",
			Version:         "2.0.0-alpha.0",
			DefaultModel:    snap.ActiveModel,
			HasRealModel:    snap.ActiveProviderID != "",
			OnlineEdgeNodes: []string{"mac-local"},
		}, out)

	case "live.session":
		return decodeInto(LiveSessionState{
			Available:       false,
			StreamConnected: false,
			SandboxID:       fmt.Sprint(params["sandboxId"]),
			Mode:            "unconfigured",
			Note:            "当前未接入远端 WebRTC 实时浏览器流，Teach-a-Task 轨迹录制可独立使用。",
		}, out)

	case "teach.start":
		uri := fmt.Sprintf("bb://scratch/demo-%d.md", time.Now().UnixMilli())
		return decodeInto(map[string]any{"traceUri": uri}, out)

	case "teach.finish":
		skillURI := "bb://skills/demo-skill.md"
		f.bbSeq++
		f.entries[skillURI] = BbEntry{
			URI:       skillURI,
			Title:     fmt.Sprint(params["title"]),
			Body:      "# 示教沉淀技能\n\n已由 LLM 从操作轨迹提炼为可复用技能。",
			Tags:      []string{"skill"},
			Rev:       1,
			BbSeq:     f.bbSeq,
			UpdatedBy: "focus:lead",
			UpdatedAt: time.Now().UnixMilli(),
		}
		return decodeInto(map[string]any{"skillUri": skillURI}, out)
	}
	return fmt.Errorf("未知 RPC 方法：%s", method)
}

func (f *FixtureTransport) llmSnapshotLocked() LlmConfigSnapshot {
	var activeID, activeModel string
	for _, p := range f.providers {
		if p.IsDefault {
			activeID = p.ID
			activeModel = p.Name + " / " + p.DefaultModel
			break
		}
	}
	return LlmConfigSnapshot{
		Providers:        append([]LlmProviderProfile(nil), f.providers...),
		ActiveProviderID: activeID,
		ActiveModel:      activeModel,
	}
}
