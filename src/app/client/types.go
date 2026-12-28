package client

import "encoding/json"

// 1:1 映射 @pipa/protocol（src/protocol/src/index.ts）的 Go 契约类型

type BbEntry struct {
	URI         string   `json:"uri"`
	Title       string   `json:"title"`
	Body        string   `json:"body"`
	Tags        []string `json:"tags"`
	Rev         int      `json:"rev"`
	BbSeq       int64    `json:"bbSeq"`
	ContentHash string   `json:"contentHash,omitempty"`
	UpdatedBy   string   `json:"updatedBy"`
	UpdatedAt   int64    `json:"updatedAt"`
}

type BbSearchHit struct {
	URI     string   `json:"uri"`
	Title   string   `json:"title"`
	Rev     int      `json:"rev"`
	Tags    []string `json:"tags"`
	Snippet string   `json:"snippet"`
	Score   float64  `json:"score"`
}

type BbGetResult struct {
	Entry      *BbEntry `json:"entry"`
	Backlinks  []string `json:"backlinks"`
	TotalLines int      `json:"totalLines"`
}

type BbPutResult struct {
	OK        bool     `json:"ok"`
	Conflict  bool     `json:"conflict,omitempty"`
	Entry     *BbEntry `json:"entry,omitempty"`
	Backlinks []string `json:"backlinks,omitempty"`
	LatestRev int      `json:"latestRev,omitempty"`
}

type Project struct {
	ID         string `json:"id"`
	Slug       string `json:"slug"`
	Title      string `json:"title"`
	Status     string `json:"status"`
	CharterURI string `json:"charterUri"`
	PulseText  string `json:"pulseText"`
	UpdatedAt  int64  `json:"updatedAt"`
}

type Task struct {
	ID        string `json:"id"`
	ProjectID string `json:"projectId"`
	Title     string `json:"title"`
	Status    string `json:"status"` // open | running | waiting | done
	DocURI    string `json:"docUri"`
	UpdatedAt int64  `json:"updatedAt"`
}

type Schedule struct {
	ID           string `json:"id"`
	Target       string `json:"target"`
	TaskID       string `json:"taskId,omitempty"`
	Title        string `json:"title"`
	Kind         string `json:"kind"` // at | every | cron | idle
	Expr         string `json:"expr"`
	Timezone     string `json:"timezone"`
	StartAt      *int64 `json:"startAt"`
	EndAt        *int64 `json:"endAt"`
	ActiveWindow string `json:"activeWindow,omitempty"`
	MaxRuns      *int   `json:"maxRuns,omitempty"`
	RunsCount    int    `json:"runsCount"`
	NextFireAt   *int64 `json:"nextFireAt"`
	LastFiredAt  *int64 `json:"lastFiredAt,omitempty"`
	ScriptURI    string `json:"scriptUri,omitempty"`
	WakePrompt   string `json:"wakePrompt"`
	Status       string `json:"status"` // active | paused | completed | cancelled
}

type ActionGate struct {
	ID          string `json:"id"`
	ProjectID   string `json:"projectId"`
	FocusID     string `json:"focusId"`
	Kind        string `json:"kind"` // approve | takeover
	Title       string `json:"title"`
	Preview     string `json:"preview"`
	PayloadJSON string `json:"payloadJson,omitempty"`
	PayloadHash string `json:"payloadHash"`
	Status      string `json:"status"` // pending | approved | rejected | expired
	Resolution  string `json:"resolution,omitempty"`
	CreatedAt   int64  `json:"createdAt"`
}

type ChatMessage struct {
	ID        string `json:"id"`
	Role      string `json:"role"` // user | assistant
	Text      string `json:"text"`
	CreatedAt int64  `json:"createdAt"`
}

type NowSnapshot struct {
	HeadEventSeq    int64        `json:"headEventSeq"`
	HeadBbSeq       int64        `json:"headBbSeq"`
	Projects        []Project    `json:"projects"`
	Gates           []ActionGate `json:"gates"`
	ActiveSchedules []Schedule   `json:"activeSchedules"`
}

type FocusStreamChunk struct {
	Kind     string `json:"kind"` // text_delta | thinking_delta | tool_start | tool_end | state
	Text     string `json:"text,omitempty"`
	CallID   string `json:"callId,omitempty"`
	Tool     string `json:"tool,omitempty"`
	Summary  string `json:"summary,omitempty"`
	OK       bool   `json:"ok,omitempty"`
	SpillURI string `json:"spillUri,omitempty"`
	State    string `json:"state,omitempty"`
}

type LiveSessionState struct {
	Available       bool   `json:"available"`
	StreamConnected bool   `json:"streamConnected"`
	SandboxID       string `json:"sandboxId"`
	Mode            string `json:"mode"`
	StreamURL       string `json:"streamUrl,omitempty"`
	Note            string `json:"note,omitempty"`
}

type LlmProviderProfile struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	Protocol     string   `json:"protocol"`
	BaseURL      string   `json:"baseUrl"`
	AuthMode     string   `json:"authMode"`
	HasAPIKey    bool     `json:"hasApiKey"`
	APIKeyHint   string   `json:"apiKeyHint"`
	Models       []string `json:"models"`
	DefaultModel string   `json:"defaultModel"`
	IsDefault    bool     `json:"isDefault"`
	UpdatedAt    int64    `json:"updatedAt"`
}

type LlmProviderUpsertInput struct {
	ID           string   `json:"id,omitempty"`
	Name         string   `json:"name"`
	Protocol     string   `json:"protocol"`
	BaseURL      string   `json:"baseUrl"`
	AuthMode     string   `json:"authMode,omitempty"`
	APIKey       string   `json:"apiKey,omitempty"`
	Models       []string `json:"models"`
	DefaultModel string   `json:"defaultModel"`
	SetAsDefault bool     `json:"setAsDefault,omitempty"`
}

type LlmConfigSnapshot struct {
	Providers        []LlmProviderProfile `json:"providers"`
	ActiveProviderID string               `json:"activeProviderId"`
	ActiveModel      string               `json:"activeModel"`
}

type LlmProbeResult struct {
	OK               bool     `json:"ok"`
	LatencyMs        int64    `json:"latencyMs"`
	Message          string   `json:"message"`
	DiscoveredModels []string `json:"discoveredModels,omitempty"`
}

type ServerSettingsInfo struct {
	Runtime         string   `json:"runtime"`
	Version         string   `json:"version"`
	DefaultModel    string   `json:"defaultModel"`
	HasRealModel    bool     `json:"hasRealModel"`
	OnlineEdgeNodes []string `json:"onlineEdgeNodes"`
}

type PushNotification struct {
	Title     string `json:"title"`
	Body      string `json:"body"`
	Urgency   string `json:"urgency"` // silent | normal | critical
	ProjectID string `json:"projectId,omitempty"`
	GateID    string `json:"gateId,omitempty"`
}

type RPCRequest struct {
	ID               string         `json:"id"`
	Method           string         `json:"method"`
	Params           map[string]any `json:"params,omitempty"`
	ClientMutationID string         `json:"clientMutationId,omitempty"`
}

type RPCError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type RPCResponse struct {
	ID     string          `json:"id"`
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *RPCError       `json:"error,omitempty"`
}

type ServerFrame struct {
	Type         string            `json:"type"`
	HeadEventSeq int64             `json:"headEventSeq,omitempty"`
	HeadBbSeq    int64             `json:"headBbSeq,omitempty"`
	ProjectID    string            `json:"projectId,omitempty"`
	FocusID      string            `json:"focusId,omitempty"`
	Chunk        *FocusStreamChunk `json:"chunk,omitempty"`
	Notification *PushNotification `json:"notification,omitempty"`
}

type QueuedMutation struct {
	ID        string         `json:"id"`
	Method    string         `json:"method"`
	Params    map[string]any `json:"params"`
	CreatedAt int64          `json:"createdAt"`
}
