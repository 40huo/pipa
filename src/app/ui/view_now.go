package appui

import (
	"context"
	"fmt"
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/lobehub/lobe-mygo/pkg/action"
	"github.com/lobehub/lobe-mygo/pkg/display"
	"github.com/lobehub/lobe-mygo/pkg/feedback"
	"github.com/lobehub/lobe-mygo/pkg/layout"
	"github.com/lobehub/lobe-mygo/pkg/lucide"
	"github.com/lobehub/lobe-mygo/pkg/theme"

	"github.com/40huo/pipa/src/app/client"
)

func greetingText(hour int) string {
	switch {
	case hour < 5:
		return "夜深了，交给我来值守吧"
	case hour < 12:
		return "早上好，今天有什么可以交给我？"
	case hour < 18:
		return "下午好，今天有什么可以交给我？"
	default:
		return "晚上好，有什么需要我持续盯盘或推进？"
	}
}

func (a *App) renderNowView(c *ui.Context, tk *theme.Tokens) {
	var gates, resolved []client.ActionGate
	var projects []client.Project
	var connStatus string
	a.Store.Read(func(s *client.Store) {
		gates = append([]client.ActionGate(nil), s.Gates...)
		resolved = append([]client.ActionGate(nil), s.ResolvedGates...)
		projects = append([]client.Project(nil), s.Projects...)
		connStatus = s.ConnStatus
	})

	// 顶栏：Lobe 标志性的极简圆点指示 Tab
	ui.Row(c).Height(46).Shrink(0).Padding(0, 14).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
		ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
			tabs := []string{"全部聚焦", fmt.Sprintf("待拍板 (%d)", len(gates))}
			for i, label := range tabs {
				active := a.homeSubTab == i
				b := ui.ButtonBase(c.Key(fmt.Sprintf("home-tab-%d", i))).Role(ui.RoleTab).
					AccessSelected(active).Label(label).Padding(5, 10).Cursor(ui.CursorPointer)
				col, weight := tk.TextTertiary, 400
				if active {
					col, weight = tk.Text, 600
				} else if b.Hovered() {
					col = tk.TextSecondary
				}
				b.Children(func() {
					ui.Text(c, label).FontSize(14).FontWeight(weight).TextColor(col)
					if active {
						ui.Box(c).Absolute().Bottom(-2).Left(0).Right(0).Column().AlignItems(ui.Center).Children(func() {
							ui.Box(c).Size(4, 4).Radius(2).Background(tk.Text)
						})
					}
				})
				if b.Clicked() {
					a.homeSubTab = i
				}
			}
		})
		ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
			statusTag := "CF / Bun 在线"
			tagColor := display.TagSuccess
			if connStatus == "error" {
				statusTag = "连接异常"
				tagColor = display.TagError
			} else if connStatus == "connecting" {
				statusTag = "连接中"
				tagColor = display.TagWarning
			}
			display.Tag(c, statusTag, display.TagProps{Color: tagColor, Size: theme.Small})
			if action.ActionIcon(c, lucide.SlidersHorizontal(), smallIcon("设置中心")).Clicked() {
				a.navigate("settings")
			}
		})
	})

	// 主滚动区：LobeHub 招牌 760px 居中大留白布局
	ui.Scroll(c.Key("page-now-scroll")).Grow(1).Basis(0).Children(func() {
		ui.Column(c).AlignItems(ui.Center).Padding(34, 24, 32, 24).Children(func() {
			ui.Column(c).Width(760).MaxWidthPercent(100).Gap(26).Children(func() {
				// 1. 问候语 + 居中 20px Lobe Composer
				ui.Column(c).Gap(18).Children(func() {
					ui.Text(c, greetingText(c.Now().Hour())).FontSize(22).FontWeight(600).
						LineHeight(1.35).LetterSpacing(-0.22).TextColor(tk.Text)
					a.renderLobeComposer(
						c, tk,
						&a.homeDraft,
						"随手吩咐一句（例如：今晚 3 点到明早 10 点每小时监控 BTC 走势并汇报）...",
						"发送",
						3,
						true,
						func() {
							text := strings.TrimSpace(a.homeDraft)
							if text == "" {
								return
							}
							a.homeDraft = ""
							if a.composerMode == "Schedule" {
								a.schedTitle = text
								a.schedPrompt = text
								a.navigate("schedules")
								return
							}
							a.runAction(func(ctx context.Context) {
								_ = a.Store.SendToProject(ctx, "personal-ops", text)
							})
							a.openTab("project:personal-ops")
						},
					)
				})

				// 2. 待你拍板（Action Gates）
				ui.Column(c).Gap(10).Children(func() {
					a.sectionHeader(c, tk, "待你拍板 · ACTION GATES", len(gates), "所有 L2 外部写操作锁参挂起，防模型二次转述")
					if len(gates) == 0 && len(resolved) == 0 {
						feedback.Alert(c, "当前无待审批动作", feedback.AlertProps{
							Type:        feedback.Success,
							Variant:     feedback.Soft,
							Description: "各项目主管正在 L0/L1 边界内平稳推进，需要拍板时会第一时间推送至此。",
						})
					}
					for _, g := range gates {
						a.renderGateCard(c.Key("gate-"+g.ID), tk, g)
					}
					for _, g := range resolved {
						a.renderResolvedGateRow(c.Key("gate-done-"+g.ID), tk, g)
					}
				})

				// 3. 项目脉冲（Project Pulse）
				if a.homeSubTab == 0 {
					ui.Column(c).Gap(8).Children(func() {
						a.sectionHeader(c, tk, "项目脉冲 · PROJECTS", len(projects), "每个项目由唯一主管汇总核心近况，点击直连")
						for _, p := range projects {
							pCopy := p
							row := ui.ButtonBase(c.Key("pulse-"+pCopy.ID)).Label(pCopy.Title).Row().
								Padding(10, 12).Gap(12).AlignItems(ui.Center).Justify(ui.SpaceBetween).
								Radius(10).Cursor(ui.CursorPointer)
							if row.Hovered() {
								row.Background(tk.FillTertiary)
							}
							row.Children(func() {
								ui.Row(c).Grow(1).Basis(0).MinWidth(0).Gap(12).AlignItems(ui.Center).Children(func() {
									display.AgentAvatar(c, display.AgentAvatarProps{
										Seed:     pCopy.Slug,
										Name:     pCopy.Title,
										Size:     34,
										State:    display.AgentIdle,
										Animated: !a.SyncMode,
									})
									ui.Column(c).Grow(1).Basis(0).MinWidth(0).Gap(2).Children(func() {
										ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
											ui.Text(c, pCopy.Title).FontSize(14).FontWeight(500).TextColor(tk.Text)
											display.Tag(c, "活跃", display.TagProps{Color: display.TagSuccess, Size: theme.Small})
										})
										pulse := pCopy.PulseText
										if pulse == "" {
											pulse = "等待下一步指令"
										}
										ui.Text(c, pulse).FontSize(12).TextColor(tk.TextSecondary).SingleLine()
									})
								})
								ui.Text(c, "进入指挥舱 →").FontSize(12).TextColor(tk.TextTertiary).Shrink(0)
							})
							if row.Clicked() {
								a.openTab("project:" + pCopy.ID)
							}
						}
					})
				}
			})
		})
	})
}

func (a *App) sectionHeader(c *ui.Context, tk *theme.Tokens, title string, count int, hint string) {
	ui.Row(c).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
		ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
			ui.Text(c, title).FontSize(12).FontWeight(600).LetterSpacing(0.4).TextColor(tk.TextSecondary)
			ui.Row(c).MinWidth(20).Height(18).PaddingX(5).Radius(5).Background(tk.FillTertiary).Center().Children(func() {
				ui.Text(c, fmt.Sprintf("%d", count)).FontSize(11).FontWeight(500).
					FontFeatures("tnum").TextColor(tk.TextTertiary)
			})
		})
		ui.Text(c, hint).FontSize(11).TextColor(tk.TextTertiary)
	})
}

func (a *App) renderGateCard(c *ui.Context, tk *theme.Tokens, g client.ActionGate) {
	bg, edge, tagColor, tagLabel := tk.WarningFillTertiary, tk.WarningBorder, display.TagWarning, "L2 外部审批"
	if g.Kind == "takeover" {
		bg, edge, tagColor, tagLabel = tk.InfoFillTertiary, tk.InfoBorder, display.TagInfo, "L3 实时接管"
	}
	ui.Column(c).Radius(12).Border(1, edge).Background(bg).Padding(13, 15).Gap(9).Children(func() {
		ui.Row(c).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
				display.Tag(c, tagLabel, display.TagProps{Color: tagColor, Size: theme.Small})
				ui.Text(c, g.Title).FontSize(13.5).FontWeight(600).TextColor(tk.Text)
			})
			ui.Text(c, g.PayloadHash).FontSize(11).TextColor(tk.TextTertiary)
		})
		ui.Box(c).Radius(8).Border(1, tk.BorderSecondary).Background(tk.BgContainer).Padding(8, 11).Children(func() {
			ui.Text(c, g.Preview).FontSize(12.5).TextColor(tk.TextSecondary)
		})
		ui.Row(c).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
			ui.Text(c, "锁参哈希校验 · 批准前零外部副作用").FontSize(11).TextColor(tk.TextSecondary)
			ui.Row(c).Gap(8).Children(func() {
				if action.Button(c, "拒绝", action.ButtonProps{Variant: action.Text, Size: theme.Small}).Clicked() {
					a.runAction(func(ctx context.Context) { _ = a.Store.ResolveGate(ctx, g, "rejected") })
				}
				if g.Kind == "takeover" {
					if action.Button(c, "进入 Live 接管", action.ButtonProps{Variant: action.Primary, Size: theme.Small}).Clicked() {
						a.liveTab = 1
						a.navigate("live")
					}
				} else {
					if action.Button(c, "一键批准", action.ButtonProps{Variant: action.Primary, Size: theme.Small}).Clicked() {
						a.runAction(func(ctx context.Context) { _ = a.Store.ResolveGate(ctx, g, "approved") })
					}
				}
			})
		})
	})
}

func (a *App) renderResolvedGateRow(c *ui.Context, tk *theme.Tokens, g client.ActionGate) {
	layout.Block(c, layout.BlockProps{Variant: layout.BlockFilled}).Padding(8, 12).Radius(10).Children(func() {
		ui.Row(c).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
				col, label := display.TagGray, "已拒绝"
				if g.Status == "approved" {
					col, label = display.TagSuccess, "✓ 已批准"
				}
				display.Tag(c, label, display.TagProps{Color: col, Size: theme.Small})
				ui.Text(c, g.Title).FontSize(12.5).TextColor(tk.TextSecondary).SingleLine()
			})
			ui.Text(c, g.PayloadHash).FontSize(11).TextColor(tk.TextTertiary)
		})
	})
}
