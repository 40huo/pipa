package appui

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/lobehub/lobe-mygo/pkg/action"
	"github.com/lobehub/lobe-mygo/pkg/choice"
	"github.com/lobehub/lobe-mygo/pkg/display"
	"github.com/lobehub/lobe-mygo/pkg/field"
	"github.com/lobehub/lobe-mygo/pkg/layout"
	"github.com/lobehub/lobe-mygo/pkg/lucide"
	"github.com/lobehub/lobe-mygo/pkg/theme"

	"github.com/40huo/pipa/src/app/client"
)

func fmtEpoch(ms *int64) string {
	if ms == nil || *ms == 0 {
		return "—"
	}
	return time.UnixMilli(*ms).Format("01-02 15:04")
}

func (a *App) renderSchedulesView(c *ui.Context, tk *theme.Tokens) {
	var schedules []client.Schedule
	var selectedPID string
	a.Store.Read(func(s *client.Store) {
		schedules = append([]client.Schedule(nil), s.Schedules...)
		selectedPID = s.SelectedProjectID
	})

	ui.Row(c).Height(46).Shrink(0).Padding(0, 14).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
		ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
			ui.Text(c, "定时与活人感节律").FontSize(14).FontWeight(600).TextColor(tk.Text)
			display.Tag(c, "DO Alarm Multiplexer", display.TagProps{Color: display.TagInfo, Size: theme.Small})
		})
		display.Tag(c, fmt.Sprintf("共 %d 条日程", len(schedules)), display.TagProps{Size: theme.Small})
	})
	ui.Box(c).Height(1).Shrink(0).Background(tk.BorderSecondary)

	ui.Scroll(c.Key("page-schedules-scroll")).Grow(1).Basis(0).Children(func() {
		ui.Column(c).AlignItems(ui.Center).Padding(22, 24, 32, 24).Children(func() {
			ui.Column(c).Width(780).MaxWidthPercent(100).Gap(20).Children(func() {
				// 1. 新建主动定时 / 起止窗监控表单
				layout.Block(c, layout.BlockProps{Variant: layout.BlockOutlined}).Padding(16).Radius(12).Children(func() {
					ui.Column(c).Gap(10).Children(func() {
						ui.Text(c, "新建主动定时 / 持续监控").FontSize(13.5).FontWeight(600).TextColor(tk.Text)
						ui.Text(c, "支持精确起止窗 [startAt, endAt] 与固定整点网格防漂移，到达截止时刻自动收官").
							FontSize(12).TextColor(tk.TextSecondary)
						field.Input(c, &a.schedTitle, field.InputProps{
							Placeholder: "标题（如：今晚 3 点到明早 10 点每小时监控 BTC）",
						})
						ui.Row(c).Gap(8).Children(func() {
							field.Input(c, &a.schedExpr, field.InputProps{
								Placeholder: "步长如 1h",
							}).Width(100)
							field.Input(c, &a.schedStart, field.InputProps{
								Placeholder: "可选开始 ISO，如 2026-12-12T03:00:00+08:00",
							}).Grow(1)
							field.Input(c, &a.schedEnd, field.InputProps{
								Placeholder: "可选结束 ISO，如 2026-12-12T10:00:00+08:00",
							}).Grow(1)
						})
						field.Input(c, &a.schedPrompt, field.InputProps{
							Placeholder: "到点唤醒指令（如：抓取 BTC 走势写黑板，暴跌超 5% 强推）",
						})
						ui.Row(c).Justify(ui.End).Children(func() {
							if action.Button(c, "创建定时日程", action.ButtonProps{
								Variant: action.Primary,
								Size:    theme.Small,
							}).Clicked() {
								title := strings.TrimSpace(a.schedTitle)
								expr, startAt, endAt, prompt := a.schedExpr, a.schedStart, a.schedEnd, a.schedPrompt
								if title != "" {
									a.schedTitle = ""
									a.schedPrompt = ""
									pid := selectedPID
									a.runAction(func(ctx context.Context) {
										_ = a.Store.CreateSchedule(ctx, pid, title, expr, startAt, endAt, prompt)
									})
								}
							}
						})
					})
				})

				// 2. 日程列表 + 整点时间槽
				if len(schedules) == 0 {
					display.Empty(c, display.EmptyProps{
						Icon:        lucide.Clock(),
						Title:       "暂无定时日程",
						Description: "可在上方创建，或在对话中直接用自然语言吩咐项目主管排期。",
					})
				}
				for _, sc := range schedules {
					s := sc
					layout.Block(c.Key("sched-"+s.ID), layout.BlockProps{Variant: layout.BlockOutlined}).
						Padding(15, 16).Radius(12).Children(func() {
						ui.Column(c).Gap(10).Children(func() {
							ui.Row(c).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
								ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
									ui.Text(c, s.Title).FontSize(14).FontWeight(600).TextColor(tk.Text)
									display.Tag(c, fmt.Sprintf("%s · %s", s.Kind, s.Expr), display.TagProps{Size: theme.Small})
								})
								ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
									if action.Button(c, "立即试跑", action.ButtonProps{
										Variant: action.Text,
										Size:    theme.Small,
									}).Clicked() {
										a.runAction(func(ctx context.Context) { _ = a.Store.RunScheduleNow(ctx, s) })
									}
									on := s.Status == "active"
									prev := on
									choice.Switch(c.Key("sw-"+s.ID), &on, choice.SwitchProps{Size: theme.Small})
									if on != prev {
										a.runAction(func(ctx context.Context) { _ = a.Store.ToggleSchedule(ctx, s) })
									}
								})
							})

							meta := fmt.Sprintf("%s · %s · 起止 %s ~ %s · 已跑 %d 次 · 下次 %s",
								s.Target, s.Timezone, fmtEpoch(s.StartAt), fmtEpoch(s.EndAt), s.RunsCount, fmtEpoch(s.NextFireAt))
							ui.Text(c, meta).FontSize(12).TextColor(tk.TextSecondary)

							if s.ScriptURI != "" {
								ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
									display.Tag(c, "0-Token 预检: "+s.ScriptURI, display.TagProps{
										Color: display.TagPurple,
										Size:  theme.Small,
									})
								})
							}

							// 为带起止窗的 every 日程渲染直观的整点网格槽
							if s.Kind == "every" && s.StartAt != nil && s.EndAt != nil && *s.EndAt > *s.StartAt {
								a.renderScheduleGridSlots(c, tk, s)
							}
						})
					})
				}
			})
		})
	})
}

func (a *App) renderScheduleGridSlots(c *ui.Context, tk *theme.Tokens, s client.Schedule) {
	step := time.Hour
	if d, err := time.ParseDuration(s.Expr); err == nil && d >= time.Minute {
		step = d
	}
	start := time.UnixMilli(*s.StartAt)
	end := time.UnixMilli(*s.EndAt)
	slots := make([]time.Time, 0, 8)
	for cur := start; !cur.After(end) && len(slots) < 8; cur = cur.Add(step) {
		slots = append(slots, cur)
	}
	if len(slots) == 0 {
		return
	}
	ui.Row(c).Gap(6).Children(func() {
		for i, ts := range slots {
			isFinal := i == len(slots)-1
			isNext := s.NextFireAt != nil && ts.UnixMilli() == *s.NextFireAt
			bg, border, col := tk.BgContainerSecondary, tk.BorderSecondary, tk.TextSecondary
			note := fmt.Sprintf("%d/%d", i+1, len(slots))
			if isNext {
				bg, border, col = tk.InfoFillTertiary, tk.InfoBorder, tk.InfoText
				note = "已武装"
			} else if isFinal {
				bg, border, col = tk.WarningFillTertiary, tk.WarningBorder, tk.WarningText
				note = "收官"
			}
			ui.Column(c.Key(fmt.Sprintf("slot-%s-%d", s.ID, i))).Grow(1).Basis(0).Padding(6, 4).
				Radius(8).Background(bg).Border(1, border).AlignItems(ui.Center).Gap(2).Children(func() {
				ui.Text(c, ts.Format("15:04")).FontSize(11).FontWeight(500).FontFeatures("tnum").TextColor(col)
				ui.Text(c, note).FontSize(10).TextColor(col)
			})
		}
	})
}
