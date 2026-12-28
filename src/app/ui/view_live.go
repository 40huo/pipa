package appui

import (
	"context"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/lobehub/lobe-mygo/pkg/action"
	"github.com/lobehub/lobe-mygo/pkg/display"
	"github.com/lobehub/lobe-mygo/pkg/layout"
	"github.com/lobehub/lobe-mygo/pkg/nav"
	"github.com/lobehub/lobe-mygo/pkg/theme"

	"github.com/40huo/pipa/src/app/client"
)

func (a *App) renderLiveView(c *ui.Context, tk *theme.Tokens) {
	var live client.LiveSessionState
	var recording bool
	var steps []string
	a.Store.Read(func(s *client.Store) {
		live = s.LiveState
		recording = s.RecordingTeach
		steps = append([]string(nil), s.TeachStepLabels...)
	})

	canTakeover := live.Available && live.StreamConnected

	ui.Row(c).Height(46).Shrink(0).Padding(0, 14).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
		ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
			ui.Text(c, "Live · 云端沙箱与示教台").FontSize(14).FontWeight(600).TextColor(tk.Text)
			if canTakeover {
				display.Tag(c, "WebRTC 已连接", display.TagProps{Color: display.TagSuccess, Size: theme.Small})
			} else {
				display.Tag(c, "仅轨迹录制可用", display.TagProps{Color: display.TagGray, Size: theme.Small})
			}
		})
		action.Segmented(c, &a.liveTab, []string{"旁观", "L3 接管", "Teach a Task"}, action.SegmentedProps{
			Size: theme.Small,
		})
	})
	ui.Box(c).Height(1).Shrink(0).Background(tk.BorderSecondary)

	ui.Scroll(c.Key("page-live-scroll")).Grow(1).Basis(0).Children(func() {
		ui.Column(c).AlignItems(ui.Center).Padding(22, 24, 32, 24).Children(func() {
			ui.Column(c).Width(760).MaxWidthPercent(100).Gap(16).Children(func() {
				layout.Block(c, layout.BlockProps{Variant: layout.BlockOutlined}).Padding(18).Radius(12).Children(func() {
					ui.Column(c).Gap(14).Children(func() {
						ui.Column(c).Height(220).Radius(10).Background(tk.BgContainerSecondary).
							Border(1, tk.BorderSecondary).Center().Padding(20).Gap(8).Children(func() {
							headline := "尚未接入远端 WebRTC 实时浏览器沙箱"
							if recording {
								headline = "正在录制 Teach-a-Task 操作轨迹至 bb://scratch/..."
							} else if canTakeover && a.liveTab == 1 {
								headline = "L3 人工接管通道就绪 · 可唤起原生 WebView 窗口操作"
							} else if canTakeover {
								headline = "沙箱实时流已连接 · " + live.SandboxID
							}
							ui.Text(c, headline).FontSize(14.5).FontWeight(600).TextColor(tk.Text)
							note := live.Note
							if note == "" {
								note = "采用 MyGo 混合原生架构：控制面为 Pure Go GPU 渲染，远端 WebRTC/noVNC 视频流通过独立原生 WebView 窗口承载。"
							}
							ui.Text(c, note).FontSize(12).TextColor(tk.TextSecondary)
						})

						ui.Row(c).Gap(10).AlignItems(ui.Center).Children(func() {
							takeoverBtn := action.Button(c, "打开原生 WebView 接管 (L3)", action.ButtonProps{
								Variant: action.Primary,
								Size:    theme.Small,
							}).Disabled(!canTakeover)
							if takeoverBtn.Clicked() && live.StreamURL != "" {
								// 使用 MyGo 混合原生 WebView 窗口打开远端 WebRTC/noVNC，无需在 Go 中手写视频解码
								mygo.NewWindow(mygo.WindowOptions{
									Title:  "Pipa Live Takeover · " + live.SandboxID,
									URL:    live.StreamURL,
									Width:  1120,
									Height: 740,
								})
							}
							teachLabel := "Teach a Task（开始示教录制）"
							if recording {
								teachLabel = "结束示教并沉淀 Skill"
							}
							if action.Button(c, teachLabel, action.ButtonProps{Size: theme.Small}).Clicked() {
								a.liveTab = 2
								a.runAction(func(ctx context.Context) { a.Store.ToggleTeachRecording(ctx) })
							}
							if action.Button(c, "刷新状态", action.ButtonProps{Variant: action.Text, Size: theme.Small}).Clicked() {
								a.runAction(func(ctx context.Context) { a.Store.RefreshLive(ctx) })
							}
						})
					})
				})

				// Teach a Task 步骤轨迹（lobe-mygo nav.Steps）
				stepItems := []nav.StepItem{
					{Title: "准备录制", Description: "在云端沙箱或任务流程中开启 Teach-a-Task"},
					{Title: "记录操作轨迹", Description: "机械落盘操作步骤至 bb://scratch/demo-*.md"},
					{Title: "提炼可复用技能", Description: "由 Project Lead 自动蒸馏沉淀到 bb://skills/"},
				}
				for _, label := range steps {
					stepItems = append(stepItems, nav.StepItem{Title: "已记录", Description: label})
				}
				curStep := 0
				if recording {
					curStep = 1
				}
				layout.Block(c, layout.BlockProps{Variant: layout.BlockFilled}).Padding(16).Radius(12).Children(func() {
					ui.Column(c).Gap(10).Children(func() {
						ui.Text(c, "Teach-a-Task 示教流程").FontSize(13).FontWeight(600).TextColor(tk.Text)
						nav.Steps(c, nav.StepsProps{
							Items:    stepItems,
							Current:  curStep,
							Vertical: true,
						})
					})
				})
			})
		})
	})
}
