package appui

import (
	"context"
	"fmt"
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/lobehub/lobe-mygo/pkg/action"
	"github.com/lobehub/lobe-mygo/pkg/display"
	"github.com/lobehub/lobe-mygo/pkg/feedback"
	"github.com/lobehub/lobe-mygo/pkg/field"
	"github.com/lobehub/lobe-mygo/pkg/layout"
	"github.com/lobehub/lobe-mygo/pkg/lucide"
	"github.com/lobehub/lobe-mygo/pkg/markdown"
	"github.com/lobehub/lobe-mygo/pkg/theme"

	"github.com/40huo/pipa/src/app/client"
)

func (a *App) renderProjectsView(c *ui.Context, tk *theme.Tokens, projectID string) {
	var proj client.Project
	var messages []client.ChatMessage
	var tasks []client.Task
	var focusState, streamingText, thinkingText, activeTool string
	var hasLLM bool
	a.Store.Read(func(s *client.Store) {
		for _, p := range s.Projects {
			if p.ID == projectID {
				proj = p
				break
			}
		}
		if proj.ID == "" && len(s.Projects) > 0 {
			proj = s.Projects[0]
		}
		messages = append([]client.ChatMessage(nil), s.Messages...)
		tasks = append([]client.Task(nil), s.Tasks...)
		focusState = s.FocusState
		streamingText = s.StreamingText
		thinkingText = s.ThinkingText
		activeTool = s.ActiveTool
		hasLLM = s.LLMConfig.ActiveProviderID != ""
	})

	avState := display.AgentIdle
	if focusState == "running" {
		avState = display.AgentWorking
	} else if focusState == "waiting_gate" {
		avState = display.AgentBlocked
	}

	// 顶部项目头栏
	ui.Row(c).Height(46).Shrink(0).Padding(0, 14).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
		ui.Row(c).Gap(9).AlignItems(ui.Center).Children(func() {
			display.AgentAvatar(c, display.AgentAvatarProps{
				Seed:     proj.Slug,
				Name:     proj.Title,
				Size:     24,
				State:    avState,
				Animated: !a.SyncMode,
			})
			ui.Text(c, proj.Title).FontSize(14).FontWeight(600).TextColor(tk.Text)
			display.Tag(c, "Project Lead · pi-durable", display.TagProps{
				Color: display.TagPurple,
				Size:  theme.Small,
			})
		})
		ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
			if action.ActionIcon(c, lucide.PanelRight(), action.ActionIconProps{
				Size:   theme.Small,
				Title:  "展开/收起 X 光透视面板",
				Active: a.xrayOpen,
			}).Clicked() {
				a.xrayOpen = !a.xrayOpen
			}
		})
	})
	ui.Box(c).Height(1).Shrink(0).Background(tk.BorderSecondary)

	// 未配置模型 API 时的轻提示横幅
	if !hasLLM {
		ui.Box(c).Padding(10, 14, 0, 14).Children(func() {
			ui.Row(c).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(10).
				Padding(8, 12).Radius(10).Background(tk.WarningFillTertiary).Border(1, tk.WarningBorder).Children(func() {
				ui.Text(c, "尚未配置 LLM 模型 API，点击配置端点、协议与密钥后立即热生效").FontSize(12).TextColor(tk.Text)
				if action.Button(c, "配置模型 API", action.ButtonProps{Variant: action.Primary, Size: theme.Small}).Clicked() {
					a.settingsTab = 0
					a.navigate("settings")
				}
			})
		})
	}

	// 主内容：中栏流式对话 + 右侧可拖拽 DraggablePanel X 光透视
	ui.Row(c).Grow(1).Basis(0).MinHeight(0).AlignItems(ui.Stretch).Children(func() {
		// 中栏对话流
		ui.Column(c).Grow(1).Basis(0).MinWidth(0).Children(func() {
			ui.Scroll(c.Key("chat-scroll-" + proj.ID)).Grow(1).Basis(0).Children(func() {
				ui.Column(c).AlignItems(ui.Center).Padding(18, 22, 18, 22).Children(func() {
					ui.Column(c).Width(720).MaxWidthPercent(100).Gap(16).Children(func() {
						if len(messages) == 0 && streamingText == "" {
							display.Empty(c, display.EmptyProps{
								Icon:        lucide.Sparkles(),
								Title:       proj.Title + " 已就绪",
								Description: "直接下达自然语言目标、排期或拆解任务，项目主管会自动写入统一黑板并调度并行 Focus。",
							})
						}
						for _, msg := range messages {
							m := msg
							if m.Role == "user" {
								ui.Row(c.Key("msg-" + m.ID)).Justify(ui.End).Children(func() {
									ui.Box(c).MaxWidthPercent(78).Padding(10, 14).Radius(14).
										Background(tk.FillSecondary).Children(func() {
										ui.Text(c, m.Text).FontSize(13.5).LineHeight(1.55).TextColor(tk.Text)
									})
								})
							} else {
								ui.Row(c.Key("msg-" + m.ID)).Gap(11).AlignItems(ui.Start).Children(func() {
									display.AgentAvatar(c, display.AgentAvatarProps{
										Seed: proj.Slug,
										Name: proj.Title,
										Size: 30,
									})
									ui.Column(c).Grow(1).Basis(0).MinWidth(0).Gap(6).Children(func() {
										markdown.Markdown(c, m.Text, markdown.MarkdownProps{
											Variant: markdown.Chat,
											OnLink: func(u string) {
												if strings.HasPrefix(u, "bb://") {
													a.runAction(func(ctx context.Context) { a.Store.OpenBlackboardEntry(ctx, u) })
													a.navigate("blackboard")
												}
											},
										})
									})
								})
							}
						}

						// 实时流式推演气泡（思考链 + 工具调用 + 流式 Markdown）
						if focusState == "running" || focusState == "waiting_gate" || streamingText != "" {
							ui.Row(c.Key("msg-streaming")).Gap(11).AlignItems(ui.Start).Children(func() {
								display.AgentAvatar(c, display.AgentAvatarProps{
									Seed:     proj.Slug,
									Name:     proj.Title,
									Size:     30,
									State:    avState,
									Animated: !a.SyncMode,
								})
								ui.Column(c).Grow(1).Basis(0).MinWidth(0).Gap(8).Children(func() {
									if thinkingText != "" || activeTool != "" {
										title := "项目主管正在推演..."
										if activeTool != "" {
											title = "正在执行工具：" + activeTool
										}
										display.Accordion(c, a.accordionOpen, display.AccordionProps{
											Variant: display.AccordionOutlined,
											Items:   []display.AccordionItem{{Key: "stream", Title: title}},
										}, func(key string) {
											body := thinkingText
											if body == "" {
												body = "正在调度工具与检索统一黑板..."
											}
											ui.Text(c, body).FontSize(12).TextColor(tk.TextSecondary)
										})
									}
									liveMd := streamingText
									if liveMd == "" {
										liveMd = "正在思考与调度工具..."
									}
									markdown.Markdown(c, liveMd, markdown.MarkdownProps{
										Variant:  markdown.Chat,
										Animated: !a.SyncMode,
									})
								})
							})
						}
					})
				})
			})

			// 底部 Lobe 20px Composer
			sendLabel := "发送"
			ph := fmt.Sprintf("直连 %s 主管下达指令（支持运行中 Steer 纠偏）...", proj.Title)
			if focusState == "running" {
				sendLabel = "中途纠偏"
				ph = "输入纠偏指令，立即 Steer 当前运行中的 Focus..."
			}
			ui.Box(c).Padding(8, 20, 14, 20).Children(func() {
				ui.Column(c).AlignItems(ui.Center).Children(func() {
					ui.Box(c).Width(720).MaxWidthPercent(100).Children(func() {
						a.renderLobeComposer(c, tk, &a.chatDraft, ph, sendLabel, 2, false, func() {
							text := strings.TrimSpace(a.chatDraft)
							if text == "" {
								return
							}
							a.chatDraft = ""
							pid := proj.ID
							a.runAction(func(ctx context.Context) {
								_ = a.Store.SendToProject(ctx, pid, text)
							})
						})
					})
				})
			})
		})

		// 右侧 DraggablePanel X 光透视栏（任务 / Focus / 宪章）
		layout.DraggablePanel(c, &a.xrayWidth, &a.xrayOpen, layout.DraggablePanelProps{
			Placement: layout.Right,
			MinSize:   256,
			MaxSize:   420,
			NoToggle:  true,
		}, func() {
			ui.Column(c).Fill().Background(tk.BgContainerSecondary).Children(func() {
				ui.Column(c).Padding(10, 12).Gap(8).Children(func() {
					ui.Row(c).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
						ui.Text(c, "X 光透视").FontSize(12.5).FontWeight(600).TextColor(tk.Text)
						display.Tag(c, fmt.Sprintf("%d 任务", len(tasks)), display.TagProps{Size: theme.Small})
					})
					action.Segmented(c, &a.xrayTab, []string{"任务", "Focus", "宪章"}, action.SegmentedProps{
						Size:  theme.Small,
						Block: true,
					})
				})
				ui.Box(c).Height(1).Shrink(0).Background(tk.BorderSecondary)

				ui.Scroll(c.Key("xray-scroll")).Grow(1).Basis(0).Children(func() {
					ui.Column(c).Padding(12).Gap(8).Children(func() {
						switch a.xrayTab {
						case 0:
							for _, t := range tasks {
								tc := t
								col := display.TagGray
								switch tc.Status {
								case "done":
									col = display.TagSuccess
								case "running":
									col = display.TagInfo
								case "waiting":
									col = display.TagWarning
								}
								blk := layout.Block(c.Key("task-"+tc.ID), layout.BlockProps{
									Variant:   layout.BlockOutlined,
									Clickable: true,
								}).Padding(10, 12).Radius(10)
								blk.Children(func() {
									ui.Column(c).Gap(5).Children(func() {
										ui.Row(c).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
											display.Tag(c, tc.Status, display.TagProps{Color: col, Size: theme.Small})
											ui.Text(c, "点击切换").FontSize(10.5).TextColor(tk.TextTertiary)
										})
										ui.Text(c, tc.Title).FontSize(12.5).TextColor(tk.Text)
									})
								})
								if blk.Clicked() {
									a.runAction(func(ctx context.Context) { _ = a.Store.ToggleTaskDone(ctx, tc) })
								}
							}
							ui.Row(c).Gap(6).AlignItems(ui.Center).Margin(4, 0, 0, 0).Children(func() {
								field.Input(c, &a.newTaskTitle, field.InputProps{
									Size:        theme.Small,
									Placeholder: "新增任务...",
								}).Grow(1)
								if action.Button(c, "+", action.ButtonProps{Size: theme.Small}).Clicked() {
									title := strings.TrimSpace(a.newTaskTitle)
									a.newTaskTitle = ""
									pid := proj.ID
									a.runAction(func(ctx context.Context) { _ = a.Store.CreateTask(ctx, pid, title) })
								}
							})

						case 1:
							feedback.Alert(c, "root · Project Lead", feedback.AlertProps{
								Type:        feedback.Info,
								Variant:     feedback.Soft,
								Description: "当前状态：" + focusState + " · 基于 pi-durable 持久化断点，休眠期零算力消耗。",
							})

						case 2:
							layout.Block(c, layout.BlockProps{Variant: layout.BlockOutlined}).Padding(12).Radius(10).Children(func() {
								ui.Column(c).Gap(8).Children(func() {
									ui.Text(c, proj.CharterURI).FontSize(12).TextColor(tk.InfoText)
									ui.Text(c, "项目宪章存放在统一黑板，本地 Obsidian 编辑后经单游标实时同步并自动唤醒主管。").
										FontSize(12).TextColor(tk.TextSecondary)
									if action.Button(c, "在统一黑板打开", action.ButtonProps{Size: theme.Small}).Clicked() {
										uri := proj.CharterURI
										a.runAction(func(ctx context.Context) { a.Store.OpenBlackboardEntry(ctx, uri) })
										a.navigate("blackboard")
									}
								})
							})
						}
					})
				})

				// 底部快捷新建项目
				ui.Box(c).Height(1).Shrink(0).Background(tk.BorderSecondary)
				ui.Row(c).Padding(10, 12).Gap(6).AlignItems(ui.Center).Children(func() {
					field.Input(c, &a.newProjTitle, field.InputProps{
						Size:        theme.Small,
						Placeholder: "新建项目...",
					}).Grow(1)
					if action.Button(c, "新建", action.ButtonProps{Size: theme.Small}).Clicked() {
						title := strings.TrimSpace(a.newProjTitle)
						a.newProjTitle = ""
						a.runAction(func(ctx context.Context) {
							if created, err := a.Store.CreateProject(ctx, title); err == nil && created != nil {
								a.openTab("project:" + created.ID)
							}
						})
					}
				})
			})
		})
	})
}
