package appui

import (
	"context"
	"fmt"
	"net/url"
	"strings"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/lobehub/lobe-mygo/pkg/action"
	"github.com/lobehub/lobe-mygo/pkg/display"
	"github.com/lobehub/lobe-mygo/pkg/field"
	"github.com/lobehub/lobe-mygo/pkg/layout"
	"github.com/lobehub/lobe-mygo/pkg/lucide"
	"github.com/lobehub/lobe-mygo/pkg/markdown"
	"github.com/lobehub/lobe-mygo/pkg/theme"

	"github.com/40huo/pipa/src/app/client"
)

func (a *App) renderBlackboardView(c *ui.Context, tk *theme.Tokens) {
	var hits []client.BbSearchHit
	var active *client.BbEntry
	var backlinks []string
	var bbSeq int64
	a.Store.Read(func(s *client.Store) {
		hits = append([]client.BbSearchHit(nil), s.BbHits...)
		if s.ActiveBbEntry != nil {
			cp := *s.ActiveBbEntry
			active = &cp
		}
		backlinks = append([]string(nil), s.ActiveBbLinks...)
		bbSeq = s.HeadBbSeq
	})

	if active != nil && a.bbDraftURI != active.URI {
		a.bbDraftURI = active.URI
		a.bbDraft = active.Body
		a.bbEditing = false
	}

	ui.Row(c).Height(46).Shrink(0).Padding(0, 14).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
		ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
			ui.Text(c, "统一全局黑板").FontSize(14).FontWeight(600).TextColor(tk.Text)
			display.Tag(c, fmt.Sprintf("Obsidian VaultSync · seq #%d", bbSeq), display.TagProps{
				Color: display.TagSuccess,
				Size:  theme.Small,
			})
		})
		if active != nil {
			ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
				if action.Button(c, "Obsidian 打开", action.ButtonProps{Variant: action.Text, Size: theme.Small}).Clicked() {
					rel := strings.TrimPrefix(active.URI, "bb://")
					_ = mygo.Shell.OpenExternal("obsidian://open?file=" + url.QueryEscape(rel))
				}
				if a.bbEditing {
					if action.Button(c, "CAS 原子保存", action.ButtonProps{Variant: action.Primary, Size: theme.Small}).Clicked() {
						body := a.bbDraft
						a.bbEditing = false
						a.runAction(func(ctx context.Context) { _ = a.Store.SaveBlackboardEntry(ctx, body) })
					}
				} else {
					if action.Button(c, "编辑正文", action.ButtonProps{Size: theme.Small}).Clicked() {
						a.bbEditing = true
					}
				}
			})
		}
	})
	ui.Box(c).Height(1).Shrink(0).Background(tk.BorderSecondary)

	ui.Row(c).Grow(1).Basis(0).MinHeight(0).AlignItems(ui.Stretch).Children(func() {
		// 左侧全局 FTS5 搜索与条目列表
		ui.Column(c).Width(256).Shrink(0).
			Background(tk.BgContainerSecondary).Padding(10).Gap(8).Children(func() {
			prevQ := a.bbQuery
			field.SearchBar(c, &a.bbQuery, field.SearchBarProps{
				Placeholder: "检索统一黑板...",
				Size:        theme.Small,
				OnSearch: func(q string) {
					a.runAction(func(ctx context.Context) { a.Store.SearchBlackboard(ctx, q) })
				},
			})
			if a.bbQuery != prevQ {
				q := a.bbQuery
				a.runAction(func(ctx context.Context) { a.Store.SearchBlackboard(ctx, q) })
			}
			ui.Scroll(c.Key("bb-list-scroll")).Grow(1).Basis(0).Children(func() {
				ui.Column(c).Gap(3).Children(func() {
					for _, hit := range hits {
						h := hit
						isCur := active != nil && active.URI == h.URI
						b := ui.ButtonBase(c.Key("bb-hit-"+h.URI)).Label(h.Title).Column().
							Padding(8, 10).Gap(2).Radius(8).AlignItems(ui.Start).Cursor(ui.CursorPointer)
						switch {
						case isCur:
							b.Background(tk.FillSecondary)
						case b.Hovered():
							b.Background(tk.FillTertiary)
						}
						b.Children(func() {
							ui.Text(c, h.Title).FontSize(12.5).FontWeight(500).TextColor(tk.Text).SingleLine()
							ui.Text(c, h.URI).FontSize(10.5).TextColor(tk.TextTertiary).SingleLine()
						})
						if b.Clicked() {
							uri := h.URI
							a.runAction(func(ctx context.Context) { a.Store.OpenBlackboardEntry(ctx, uri) })
						}
					}
				})
			})
		})
		ui.Box(c).Width(1).Shrink(0).Background(tk.BorderSecondary)

		// 右侧黑板正文阅读与 CAS 编辑
		ui.Scroll(c.Key("bb-detail-scroll")).Grow(1).Basis(0).Children(func() {
			ui.Column(c).AlignItems(ui.Center).Padding(22, 24, 32, 24).Children(func() {
				ui.Column(c).Width(740).MaxWidthPercent(100).Gap(14).Children(func() {
					if active == nil {
						display.Empty(c, display.EmptyProps{
							Icon:        lucide.BookOpen(),
							Title:       "选择一条黑板知识",
							Description: "所有项目与任务共享同一座个人黑板，支持 [[WikiLink]] 双链与 Obsidian 双向实时同步。",
						})
						return
					}
					ui.Column(c).Gap(4).Children(func() {
						ui.Text(c, active.Title).FontSize(18).FontWeight(600).TextColor(tk.Text)
						ui.Text(c, fmt.Sprintf("%s · rev %d · seq #%d · updated by %s",
							active.URI, active.Rev, active.BbSeq, active.UpdatedBy)).
							FontSize(11.5).TextColor(tk.TextTertiary)
					})
					if len(active.Tags) > 0 {
						ui.Row(c).Gap(6).Children(func() {
							for _, tag := range active.Tags {
								display.Tag(c.Key("tag-"+tag), "#"+tag, display.TagProps{Size: theme.Small})
							}
						})
					}
					if a.bbEditing {
						field.TextArea(c, &a.bbDraft, field.TextAreaProps{
							Variant:     field.InputOutlined,
							Placeholder: "Markdown 正文（支持 [[WikiLink]] 与 > [!pipa] 批注）...",
							MinRows:     14,
							MaxRows:     28,
						})
					} else {
						layout.Block(c, layout.BlockProps{Variant: layout.BlockOutlined}).Padding(18).Radius(12).Children(func() {
							markdown.Markdown(c, active.Body, markdown.MarkdownProps{
								Variant: markdown.Default,
							})
						})
					}
					if len(backlinks) > 0 {
						layout.Block(c, layout.BlockProps{Variant: layout.BlockFilled}).Padding(10, 14).Radius(10).Children(func() {
							ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
								ui.Text(c, "反向链接 (bb_backlinks)：").FontSize(11.5).TextColor(tk.TextSecondary)
								for _, bl := range backlinks {
									target := bl
									if action.Button(c.Key("bl-"+target), target, action.ButtonProps{
										Variant: action.Link,
										Size:    theme.Small,
									}).Clicked() {
										a.runAction(func(ctx context.Context) { a.Store.OpenBlackboardEntry(ctx, target) })
									}
								}
							})
						})
					}
				})
			})
		})
	})
}
