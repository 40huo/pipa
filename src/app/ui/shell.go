package appui

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/lobehub/lobe-mygo/pkg/action"
	"github.com/lobehub/lobe-mygo/pkg/display"
	"github.com/lobehub/lobe-mygo/pkg/feedback"
	"github.com/lobehub/lobe-mygo/pkg/layout"
	"github.com/lobehub/lobe-mygo/pkg/lucide"
	"github.com/lobehub/lobe-mygo/pkg/theme"

	"github.com/40huo/pipa/src/app/client"
)

type tabItem struct {
	key     string
	history []string
	at      int
}

type pendingToast struct {
	kind string
	msg  string
}

// App 持有 Pipa v2 Lobe MyGo 桌面端的全部视图状态与数据 Store。
type App struct {
	Store    *client.Store
	SyncMode bool // 无头测试时置 true，避免并发竞态

	winMu sync.RWMutex
	win   *mygo.Window

	toastMu       sync.Mutex
	pendingToasts []pendingToast

	// Shell & Navigation
	sidebarOpen  bool
	sidebarWidth float32
	tabs         []tabItem
	activeTab    int
	projectsFold bool

	// Now
	homeSubTab   int // 0=全部聚焦, 1=待拍板
	homeDraft    string
	composerMode string // Concierge | Schedule
	modeMenuOpen bool

	// Projects
	chatDraft     string
	xrayOpen      bool
	xrayWidth     float32
	xrayTab       int // 0=任务, 1=Focus, 2=宪章
	newProjTitle  string
	newTaskTitle  string
	accordionOpen map[string]bool

	// Schedules
	schedTitle  string
	schedExpr   string
	schedStart  string
	schedEnd    string
	schedPrompt string

	// Blackboard
	bbQuery    string
	bbEditing  bool
	bbDraft    string
	bbDraftURI string

	// Live
	liveTab int // 0=旁观, 1=L3 接管, 2=Teach a Task

	// Settings
	settingsTab      int // 0=模型 API, 1=后端与 Edge, 2=外观
	themeChoice      int // 0=跟随系统, 1=浅色, 2=深色
	llmEditingID     string
	llmName          string
	llmProtocolIdx   int
	llmBaseURL       string
	llmAPIKey        string
	llmDefaultModel  string
	llmExtraModels   string
	endpointDraft    string
	tokenDraft       string
	endpointDraftSet bool
}

func NewApp(store *client.Store) *App {
	a := &App{
		Store:         store,
		sidebarOpen:   true,
		sidebarWidth:  244,
		tabs:          []tabItem{{key: "now", history: []string{"now"}, at: 0}},
		activeTab:     0,
		composerMode:  "Concierge",
		xrayOpen:      true,
		xrayWidth:     296,
		accordionOpen: map[string]bool{"stream": true},
		schedExpr:     "1h",
		llmName:       "DeepSeek",
		llmProtocolIdx: 1,
		llmBaseURL:    "https://api.deepseek.com/v1",
		llmDefaultModel: "deepseek-chat",
		llmExtraModels: "deepseek-chat, deepseek-reasoner",
	}
	store.SetCallbacks(a.Invalidate, a.EnqueueToast)
	return a
}

func (a *App) SetWindow(w *mygo.Window) {
	a.winMu.Lock()
	a.win = w
	a.winMu.Unlock()
}

func (a *App) Invalidate() {
	a.winMu.RLock()
	w := a.win
	a.winMu.RUnlock()
	if w != nil {
		w.Invalidate()
	}
}

func (a *App) EnqueueToast(kind, msg string) {
	a.toastMu.Lock()
	a.pendingToasts = append(a.pendingToasts, pendingToast{kind: kind, msg: msg})
	a.toastMu.Unlock()
	a.Invalidate()
}

func (a *App) runAction(fn func(ctx context.Context)) {
	if a.SyncMode {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		fn(ctx)
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		fn(ctx)
		a.Invalidate()
	}()
}

func (a *App) currentRoute() string {
	if a.activeTab < 0 || a.activeTab >= len(a.tabs) {
		return "now"
	}
	return a.tabs[a.activeTab].key
}

func (a *App) navigate(route string) {
	if a.activeTab < 0 || a.activeTab >= len(a.tabs) {
		a.tabs = []tabItem{{key: route, history: []string{route}, at: 0}}
		a.activeTab = 0
		return
	}
	t := &a.tabs[a.activeTab]
	if t.key == route {
		return
	}
	t.history = append(t.history[:t.at+1], route)
	t.at = len(t.history) - 1
	t.key = route
	if strings.HasPrefix(route, "project:") {
		pid := strings.TrimPrefix(route, "project:")
		a.runAction(func(ctx context.Context) {
			a.Store.SelectProject(ctx, pid)
		})
	}
	if route == "live" {
		a.runAction(func(ctx context.Context) {
			a.Store.RefreshLive(ctx)
		})
	}
}

func (a *App) openTab(route string) {
	for i, t := range a.tabs {
		if t.key == route {
			a.activeTab = i
			if strings.HasPrefix(route, "project:") {
				pid := strings.TrimPrefix(route, "project:")
				a.runAction(func(ctx context.Context) {
					a.Store.SelectProject(ctx, pid)
				})
			}
			return
		}
	}
	a.tabs = append(a.tabs, tabItem{key: route, history: []string{route}, at: 0})
	a.activeTab = len(a.tabs) - 1
	if strings.HasPrefix(route, "project:") {
		pid := strings.TrimPrefix(route, "project:")
		a.runAction(func(ctx context.Context) {
			a.Store.SelectProject(ctx, pid)
		})
	}
}

func (a *App) closeTab(idx int) {
	if len(a.tabs) <= 1 || idx < 0 || idx >= len(a.tabs) {
		return
	}
	a.tabs = append(a.tabs[:idx], a.tabs[idx+1:]...)
	if a.activeTab >= len(a.tabs) {
		a.activeTab = len(a.tabs) - 1
	}
}

func (a *App) canBack() bool {
	return a.activeTab < len(a.tabs) && a.tabs[a.activeTab].at > 0
}

func (a *App) canForward() bool {
	return a.activeTab < len(a.tabs) && a.tabs[a.activeTab].at < len(a.tabs[a.activeTab].history)-1
}

func (a *App) goBack() {
	if !a.canBack() {
		return
	}
	t := &a.tabs[a.activeTab]
	t.at--
	t.key = t.history[t.at]
}

func (a *App) goForward() {
	if !a.canForward() {
		return
	}
	t := &a.tabs[a.activeTab]
	t.at++
	t.key = t.history[t.at]
}

func (a *App) routeMeta(route string) (string, *ui.SVG) {
	switch route {
	case "now":
		return "Now · 此刻", lucide.Home()
	case "schedules":
		return "定时与节律", lucide.Clock()
	case "blackboard":
		return "统一黑板", lucide.BookOpen()
	case "live":
		return "Live 沙箱", lucide.Monitor()
	case "settings":
		return "设置中心", lucide.Settings()
	}
	if strings.HasPrefix(route, "project:") {
		pid := strings.TrimPrefix(route, "project:")
		title := pid
		a.Store.Read(func(s *client.Store) {
			for _, p := range s.Projects {
				if p.ID == pid {
					title = p.Title
					break
				}
			}
		})
		return title, lucide.Sparkles()
	}
	return route, lucide.Home()
}

// Root 是整个 Pipa v2 Lobe MyGo 应用的根渲染函数。
func (a *App) Root(c *ui.Context) {
	theme.Apply(c)
	tk := theme.TokensOf(c)

	a.drainToasts(c)

	page := ui.Column(c).Fill()
	if !c.Vibrancy() {
		page.Background(tk.BgLayout)
	}
	page.Children(func() {
		a.renderTitleBar(c, tk)
		ui.Row(c).Grow(1).Basis(0).MinHeight(0).AlignItems(ui.Stretch).Children(func() {
			a.renderSidebar(c, tk)
			a.renderContentCard(c, tk)
		})
		feedback.ToastHost(c, feedback.ToastHostProps{})
	})
}

func (a *App) drainToasts(c *ui.Context) {
	a.toastMu.Lock()
	items := a.pendingToasts
	a.pendingToasts = nil
	a.toastMu.Unlock()
	for _, it := range items {
		tt := feedback.ToastInfo
		switch it.kind {
		case "success":
			tt = feedback.ToastSuccess
		case "warning":
			tt = feedback.ToastWarning
		case "error":
			tt = feedback.ToastError
		}
		feedback.ShowToast(c, feedback.ToastProps{Title: it.msg, Type: tt})
	}
}

func smallIcon(title string) action.ActionIconProps {
	return action.ActionIconProps{Size: theme.Small, Title: title}
}

func (a *App) renderTitleBar(c *ui.Context, tk *theme.Tokens) {
	bar := c.TitleBar()
	height := float32(38)
	if bar.Height > 0 {
		height = bar.Height
	}
	inset := float32(0)
	if bar.Left > 0 {
		inset = max(bar.Left+8, 80) - 12
	}

	var connStatus string
	var bbSeq int64
	var edgeNodes []string
	a.Store.Read(func(s *client.Store) {
		connStatus = s.ConnStatus
		bbSeq = s.HeadBbSeq
		if s.ServerInfo != nil {
			edgeNodes = append([]string(nil), s.ServerInfo.OnlineEdgeNodes...)
		}
	})

	ui.Row(c).Height(height).Shrink(0).AlignItems(ui.Center).
		Padding(0, bar.Right+12, 0, 12).DragWindow().Children(func() {
		navW := float32(116) + inset
		if a.sidebarOpen {
			navW = max(a.sidebarWidth-12, navW)
		}
		ui.Row(c).Width(navW).Shrink(0).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).
			Padding(0, 8, 0, inset).Children(func() {
			icon := lucide.PanelLeftClose()
			if !a.sidebarOpen {
				icon = lucide.PanelLeftOpen()
			}
			if action.ActionIcon(c, icon, smallIcon("切换侧栏")).Clicked() {
				a.sidebarOpen = !a.sidebarOpen
			}
			ui.Row(c).Gap(2).AlignItems(ui.Center).Children(func() {
				if action.ActionIcon(c, lucide.ArrowLeft(), smallIcon("后退")).Disabled(!a.canBack()).Clicked() {
					a.goBack()
				}
				if action.ActionIcon(c, lucide.ArrowRight(), smallIcon("前进")).Disabled(!a.canForward()).Clicked() {
					a.goForward()
				}
			})
		})

		// 浏览器式圆角标签栏
		activate, closing := -1, -1
		ui.Row(c).Grow(1).Basis(0).MinWidth(0).Gap(3).AlignItems(ui.Center).Children(func() {
			for i, t := range a.tabs {
				label, icon := a.routeMeta(t.key)
				active := i == a.activeTab
				closable := len(a.tabs) > 1
				row := ui.Row(c.Key(fmt.Sprintf("tab-%d-%s", i, t.key))).Height(26).Basis(180).Grow(0).Shrink(1).
					MinWidth(52).MaxWidth(196).Clip().Radius(tk.BorderRadius).AlignItems(ui.Center)
				hovered := row.Hovered()
				switch {
				case active && tk.Dark:
					row.MinWidth(136).Background(tk.FillSecondary).InsetShadow(0, 0, 0, 1, tk.BorderSecondary)
				case active:
					tk.Elevate(row.MinWidth(136).Background(tk.BgElevated), theme.BoxShadowTertiary)
				case hovered:
					row.Background(tk.FillQuaternary)
				}
				showClose := closable && hovered
				row.Children(func() {
					b := ui.ButtonBase(c).Role(ui.RoleTab).AccessSelected(active).Label(label).
						Grow(1).MinWidth(0).AlignSelf(ui.Stretch).Row().Justify(ui.Start).AlignItems(ui.Center).
						Gap(6).Padding(0, 6, 0, 8).Cursor(ui.CursorPointer)
					b.Children(func() {
						ui.Icon(c, icon).FontSize(13).TextColor(tk.TextSecondary).Shrink(0)
						txt := ui.Text(c, label).FontSize(tk.FontSizeSM).TextColor(tk.Text).SingleLine()
						if showClose {
							txt.Margin(0, 17, 0, 0)
						}
					})
					if b.Clicked() {
						activate = i
					}
					if closable {
						x := action.ActionIcon(c, lucide.X(), smallIcon("关闭标签")).
							Absolute().Right(3).Top(3).Size(20, 20).Radius(5)
						if !showClose {
							x.Opacity(0)
						}
						if x.Clicked() {
							closing = i
						}
					}
				})
			}
			if action.ActionIcon(c, lucide.Plus(), smallIcon("打开统一黑板标签")).Clicked() {
				a.openTab("blackboard")
			}
		})
		if activate >= 0 {
			a.activeTab = activate
		}
		if closing >= 0 {
			a.closeTab(closing)
		}

		// 右侧 Edge & 云端连接状态图标
		ui.Row(c).Shrink(0).Gap(4).AlignItems(ui.Center).Children(func() {
			edgeTitle := fmt.Sprintf("本机 Edge (%d 在线 · VaultSync #%d)", len(edgeNodes), bbSeq)
			if action.ActionIcon(c, lucide.HardDrive(), smallIcon(edgeTitle)).Clicked() {
				a.settingsTab = 1
				a.navigate("settings")
			}
			wsTitle := "后端连接：" + connStatus
			if action.ActionIcon(c, lucide.Wifi(), smallIcon(wsTitle)).Clicked() {
				a.runAction(func(ctx context.Context) { a.Store.RefreshNow(ctx) })
				a.EnqueueToast("info", "正在同步最新状态快照...")
			}
		})
	})
}

func (a *App) renderSidebar(c *ui.Context, tk *theme.Tokens) {
	layout.DraggablePanel(c, &a.sidebarWidth, &a.sidebarOpen, layout.DraggablePanelProps{
		Placement: layout.Left,
		MinSize:   224,
		MaxSize:   360,
		NoToggle:  true,
		NoBorder:  true,
	}, func() {
		var projects []client.Project
		var pendingGates, activeScheds, outbox int
		var focusState, selectedPID, activeModel string
		a.Store.Read(func(s *client.Store) {
			projects = append([]client.Project(nil), s.Projects...)
			pendingGates = len(s.Gates)
			for _, sc := range s.Schedules {
				if sc.Status == "active" {
					activeScheds++
				}
			}
			outbox = s.OutboxCount
			focusState = s.FocusState
			selectedPID = s.SelectedProjectID
			activeModel = s.LLMConfig.ActiveModel
		})

		cur := a.currentRoute()
		ui.Column(c).Fill().TextColor(tk.TextSecondary).Children(func() {
			// 顶部工作区头 + 带红点的通知铃铛
			ui.Row(c).Shrink(0).Padding(6, 8, 10, 10).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
				ws := ui.ButtonBase(c).Label("pipa v2").Row().Gap(8).AlignItems(ui.Center).
					Padding(4, 8, 4, 4).Radius(tk.BorderRadius).Cursor(ui.CursorPointer)
				if ws.Hovered() {
					ws.Background(tk.FillTertiary)
				}
				ws.Children(func() {
					display.AgentAvatar(c, display.AgentAvatarProps{
						Seed:     "pipa-v2-core",
						Name:     "pipa v2",
						Size:     24,
						State:    display.AgentIdle,
						Animated: !a.SyncMode,
					})
					ui.Text(c, "pipa v2").FontSize(14).FontWeight(600).TextColor(tk.Text)
				})
				if ws.Clicked() {
					a.navigate("now")
				}

				ui.Box(c).Children(func() {
					bell := action.ActionIcon(c, lucide.Bell(), action.ActionIconProps{
						BlockSize: 28,
						GlyphSize: 16,
						Title:     "待你拍板",
					})
					if bell.Clicked() {
						a.homeSubTab = 1
						a.navigate("now")
					}
					if pendingGates > 0 {
						ui.Box(c).Absolute().Top(3).Right(3).Size(7, 7).Radius(4).Background(tk.Error).IgnoreInput(true)
					}
				})
			})

			// 主导航与项目列表
			ui.Scroll(c.Key("sidebar-scroll")).Grow(1).Basis(0).Children(func() {
				ui.Column(c).PaddingX(6).Gap(10).Children(func() {
					ui.Column(c).Gap(2).Children(func() {
						if a.navRow(c.Key("nav-now"), tk, "Now · 此刻", lucide.Home(), nil, cur == "now", pendingGates, display.TagWarning) {
							a.homeSubTab = 0
							a.navigate("now")
						}
						if a.navRow(c.Key("nav-schedules"), tk, "定时与节律", lucide.Clock(), nil, cur == "schedules", activeScheds, "") {
							a.navigate("schedules")
						}
						if a.navRow(c.Key("nav-blackboard"), tk, "统一黑板", lucide.BookOpen(), nil, cur == "blackboard", 0, "") {
							a.navigate("blackboard")
						}
						if a.navRow(c.Key("nav-live"), tk, "Live 沙箱", lucide.Monitor(), nil, cur == "live", 0, "") {
							a.navigate("live")
						}
					})

					// 活跃项目 · Agents 分组
					ui.Column(c).Gap(2).Children(func() {
						head := ui.ButtonBase(c).Label("活跃项目").Row().Gap(6).AlignItems(ui.Center).
							Justify(ui.SpaceBetween).Padding(4, 8).Radius(tk.BorderRadius).Cursor(ui.CursorPointer)
						if head.Hovered() {
							head.Background(tk.FillTertiary)
						}
						head.Children(func() {
							ui.Text(c, "活跃项目 · Agents").FontSize(11).FontWeight(600).TextColor(tk.TextDescription)
							ui.Text(c, fmt.Sprintf("%d", len(projects))).FontSize(11).TextColor(tk.TextTertiary)
						})
						if head.Clicked() {
							a.projectsFold = !a.projectsFold
						}
						if !a.projectsFold {
							for _, p := range projects {
								pCopy := p
								route := "project:" + pCopy.ID
								avState := display.AgentIdle
								if pCopy.ID == selectedPID && focusState == "running" {
									avState = display.AgentWorking
								} else if pCopy.ID == selectedPID && focusState == "waiting_gate" {
									avState = display.AgentBlocked
								}
								avFn := func() {
									display.AgentAvatar(c, display.AgentAvatarProps{
										Seed:     pCopy.Slug,
										Name:     pCopy.Title,
										Size:     22,
										State:    avState,
										Animated: !a.SyncMode,
									})
								}
								if a.navRow(c.Key("nav-proj-"+pCopy.ID), tk, pCopy.Title, nil, avFn, cur == route, 0, "") {
									a.openTab(route)
								}
							}
						}
					})
				})
			})

			// 底部状态与设置入口
			ui.Column(c).Shrink(0).Padding(8, 6, 8, 6).Gap(4).Children(func() {
				if outbox > 0 {
					display.Tag(c, fmt.Sprintf("待补发离线队列 %d", outbox), display.TagProps{
						Color: display.TagWarning,
						Size:  theme.Small,
					})
				}
				label := "设置与模型 API"
				if activeModel != "" {
					label = activeModel
				}
				if a.navRow(c.Key("nav-settings"), tk, label, lucide.Settings(), nil, cur == "settings", 0, "") {
					a.navigate("settings")
				}
			})
		})
	})
}

func (a *App) navRow(c *ui.Context, tk *theme.Tokens, label string, icon *ui.SVG, avatar func(), active bool, count int, badgeColor display.TagColor) bool {
	b := ui.ButtonBase(c).Label(label).Row().Height(34).PaddingX(8).Gap(8).
		AlignItems(ui.Center).Justify(ui.SpaceBetween).Radius(tk.BorderRadius).Cursor(ui.CursorPointer)
	switch {
	case active:
		b.Background(tk.FillSecondary)
	case b.Hovered():
		b.Background(tk.FillTertiary)
	}
	b.Children(func() {
		ui.Row(c).Grow(1).Basis(0).MinWidth(0).Gap(8).AlignItems(ui.Center).Children(func() {
			if avatar != nil {
				avatar()
			} else if icon != nil {
				col := tk.TextSecondary
				if active {
					col = tk.Text
				}
				ui.Icon(c, icon).FontSize(15).TextColor(col).Shrink(0)
			}
			txtCol, weight := tk.TextSecondary, 400
			if active {
				txtCol, weight = tk.Text, 500
			}
			ui.Text(c, label).FontSize(13).FontWeight(weight).TextColor(txtCol).SingleLine()
		})
		if count > 0 {
			display.Tag(c, fmt.Sprintf("%d", count), display.TagProps{
				Color: badgeColor,
				Size:  theme.Small,
			})
		}
	})
	return b.Clicked()
}

func (a *App) renderContentCard(c *ui.Context, tk *theme.Tokens) {
	inset := float32(0)
	if !a.sidebarOpen {
		inset = 8
	}
	edge := tk.Border
	if tk.Dark {
		edge = tk.BorderSecondary
	}
	route := a.currentRoute()
	ui.Column(c).Grow(1).Basis(0).MinWidth(0).Margin(0, 8, 8, inset).
		Radius(tk.BorderRadiusLG).Background(tk.BgContainer).Border(1, edge).Clip().
		Children(func() {
			switch {
			case route == "now":
				a.renderNowView(c, tk)
			case strings.HasPrefix(route, "project:"):
				a.renderProjectsView(c, tk, strings.TrimPrefix(route, "project:"))
			case route == "schedules":
				a.renderSchedulesView(c, tk)
			case route == "blackboard":
				a.renderBlackboardView(c, tk)
			case route == "live":
				a.renderLiveView(c, tk)
			case route == "settings":
				a.renderSettingsView(c, tk)
			default:
				a.renderNowView(c, tk)
			}
		})
}
