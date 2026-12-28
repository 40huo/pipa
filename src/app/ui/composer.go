package appui

import (
	"github.com/egoist/mygo/ui"
	"github.com/lobehub/lobe-mygo/pkg/action"
	"github.com/lobehub/lobe-mygo/pkg/field"
	"github.com/lobehub/lobe-mygo/pkg/lucide"
	"github.com/lobehub/lobe-mygo/pkg/overlay"
	"github.com/lobehub/lobe-mygo/pkg/theme"

	"github.com/40huo/pipa/src/app/client"
)

// renderLobeComposer 复刻 LobeHub Desktop 标志性的 20px 圆角悬浮 Composer 卡片。
func (a *App) renderLobeComposer(
	c *ui.Context,
	tk *theme.Tokens,
	draft *string,
	placeholder string,
	sendLabel string,
	minRows int,
	showMode bool,
	onSubmit func(),
) {
	var activeModel string
	a.Store.Read(func(s *client.Store) {
		activeModel = s.LLMConfig.ActiveModel
	})
	if activeModel == "" {
		activeModel = "配置模型 API"
	}

	edge := tk.Fill
	if tk.Dark {
		edge = tk.FillSecondary
	}
	ui.Column(c).Radius(20).Border(1, edge).Background(tk.BgElevated).ZIndex(1).
		Shadow(0, 1, 2, 0, ui.RGBA(0, 0, 0, 0.03)).
		Shadow(0, 12, 32, 0, ui.RGBA(0, 0, 0, 0.045)).
		Children(func() {
			ui.Box(c).Padding(10, 14, 4, 14).Children(func() {
				field.TextArea(c, draft, field.TextAreaProps{
					Variant:     field.InputBorderless,
					Placeholder: placeholder,
					MinRows:     minRows,
					MaxRows:     8,
				}).Label(placeholder).FontSize(14).LineHeight(1.45)
			})
			ui.Row(c).Padding(4, 10, 10, 10).Gap(6).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
				ui.Row(c).Gap(4).AlignItems(ui.Center).Children(func() {
					if showMode {
						a.composerModePicker(c, tk)
					}
					if action.ActionIcon(c, lucide.Plus(), action.ActionIconProps{
						Size:  theme.Small,
						Title: "挂载统一黑板文档",
					}).Clicked() {
						a.openTab("blackboard")
					}
				})
				ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
					modelBtn := ui.ButtonBase(c).Label(activeModel).Row().Height(28).PaddingX(8).Gap(5).
						AlignItems(ui.Center).Radius(tk.BorderRadius).Cursor(ui.CursorPointer)
					if modelBtn.Hovered() {
						modelBtn.Background(tk.FillSecondary)
					}
					modelBtn.Children(func() {
						ui.Icon(c, lucide.Sparkles()).FontSize(13).TextColor(tk.TextSecondary)
						ui.Text(c, activeModel).FontSize(12).TextColor(tk.TextSecondary).SingleLine()
					})
					if modelBtn.Clicked() {
						a.settingsTab = 0
						a.navigate("settings")
					}

					if action.Button(c, sendLabel, action.ButtonProps{
						Variant: action.Primary,
						Size:    theme.Small,
					}).Clicked() {
						onSubmit()
					}
				})
			})
		})
}

func (a *App) composerModePicker(c *ui.Context, tk *theme.Tokens) {
	items := []overlay.MenuItem{
		{Key: "Concierge", Label: "Concierge 总控分诊", Icon: lucide.Infinity()},
		{Key: "Schedule", Label: "创建定时监控", Icon: lucide.Clock()},
	}
	chosen := overlay.DropdownMenu(c, &a.modeMenuOpen, overlay.DropdownMenuProps{Items: items}, func(t ui.Element) {
		t.Label("输入模式").Row().Height(28).PaddingX(8).Gap(5).AlignItems(ui.Center).
			Radius(tk.BorderRadius).Cursor(ui.CursorPointer)
		if t.Hovered() || a.modeMenuOpen {
			t.Background(tk.FillSecondary)
		}
		t.Children(func() {
			icon := lucide.Infinity()
			if a.composerMode == "Schedule" {
				icon = lucide.Clock()
			}
			ui.Icon(c, icon).FontSize(13).TextColor(tk.TextSecondary)
			ui.Text(c, a.composerMode).FontSize(12).TextColor(tk.TextSecondary)
			ui.Icon(c, lucide.ChevronDown()).FontSize(12).TextColor(tk.TextTertiary)
		})
	})
	if chosen != "" {
		a.composerMode = chosen
	}
}
