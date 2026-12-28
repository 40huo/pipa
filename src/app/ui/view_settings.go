package appui

import (
	"context"
	"fmt"
	"strings"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/lobehub/lobe-mygo/pkg/action"
	"github.com/lobehub/lobe-mygo/pkg/display"
	"github.com/lobehub/lobe-mygo/pkg/feedback"
	"github.com/lobehub/lobe-mygo/pkg/field"
	"github.com/lobehub/lobe-mygo/pkg/layout"
	"github.com/lobehub/lobe-mygo/pkg/theme"

	"github.com/40huo/pipa/src/app/client"
)

type llmPreset struct {
	Label        string
	ProtocolIdx  int
	BaseURL      string
	DefaultModel string
	Models       string
}

var (
	llmProtocols = []string{
		"anthropic-messages",
		"openai-completions",
		"openai-responses",
		"google-generative-ai",
	}
	llmProtocolLabels = []string{
		"Anthropic",
		"OpenAI 兼容",
		"OpenAI Responses",
		"Gemini",
	}
	llmPresets = []llmPreset{
		{Label: "Anthropic", ProtocolIdx: 0, BaseURL: "https://api.anthropic.com", DefaultModel: "claude-sonnet-4-5", Models: "claude-sonnet-4-5, claude-opus-4-5"},
		{Label: "OpenAI", ProtocolIdx: 2, BaseURL: "https://api.openai.com/v1", DefaultModel: "gpt-4.1", Models: "gpt-4.1, gpt-4.1-mini, o4-mini"},
		{Label: "DeepSeek", ProtocolIdx: 1, BaseURL: "https://api.deepseek.com/v1", DefaultModel: "deepseek-chat", Models: "deepseek-chat, deepseek-reasoner"},
		{Label: "Gemini", ProtocolIdx: 3, BaseURL: "https://generativelanguage.googleapis.com/v1beta", DefaultModel: "gemini-2.5-pro", Models: "gemini-2.5-pro, gemini-2.5-flash"},
		{Label: "本机 Ollama", ProtocolIdx: 1, BaseURL: "http://127.0.0.1:11434/v1", DefaultModel: "qwen2.5:14b", Models: "qwen2.5:14b, deepseek-r1:14b"},
	}
)

func (a *App) renderSettingsView(c *ui.Context, tk *theme.Tokens) {
	var llmCfg client.LlmConfigSnapshot
	var probeRes *client.LlmProbeResult
	var probing bool
	var serverInfo *client.ServerSettingsInfo
	var connStatus, connErr, curEndpoint, curToken string
	var outbox int
	a.Store.Read(func(s *client.Store) {
		llmCfg = s.LLMConfig
		if s.ProbeRes != nil {
			cp := *s.ProbeRes
			probeRes = &cp
		}
		probing = s.Probing
		if s.ServerInfo != nil {
			cp := *s.ServerInfo
			serverInfo = &cp
		}
		connStatus = s.ConnStatus
		connErr = s.ConnError
		curEndpoint = s.EndpointURL
		curToken = s.AuthToken
		outbox = s.OutboxCount
	})
	if !a.endpointDraftSet {
		a.endpointDraft = curEndpoint
		a.tokenDraft = curToken
		a.endpointDraftSet = true
	}

	ui.Row(c).Height(46).Shrink(0).Padding(0, 14).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
		ui.Text(c, "设置中心").FontSize(14).FontWeight(600).TextColor(tk.Text)
		action.Segmented(c, &a.settingsTab, []string{"模型 API", "后端与 Edge", "外观"}, action.SegmentedProps{
			Size: theme.Small,
		})
	})
	ui.Box(c).Height(1).Shrink(0).Background(tk.BorderSecondary)

	ui.Scroll(c.Key("page-settings-scroll")).Grow(1).Basis(0).Children(func() {
		ui.Column(c).AlignItems(ui.Center).Padding(22, 24, 32, 24).Children(func() {
			ui.Column(c).Width(740).MaxWidthPercent(100).Gap(16).Children(func() {
				switch a.settingsTab {
				case 0:
					a.renderLLMSettings(c, tk, llmCfg, probeRes, probing)
				case 1:
					a.renderConnectionSettings(c, tk, serverInfo, connStatus, connErr, outbox)
				case 2:
					a.renderAppearanceSettings(c, tk)
				}
			})
		})
	})
}

func (a *App) renderLLMSettings(c *ui.Context, tk *theme.Tokens, cfg client.LlmConfigSnapshot, probe *client.LlmProbeResult, probing bool) {
	if len(cfg.Providers) > 0 {
		ui.Column(c).Gap(8).Children(func() {
			ui.Text(c, "已配置的模型供应商（切换默认立即热生效）").FontSize(12).FontWeight(600).TextColor(tk.TextSecondary)
			for _, p := range cfg.Providers {
				pr := p
				layout.Block(c.Key("prov-"+pr.ID), layout.BlockProps{Variant: layout.BlockOutlined}).
					Padding(12, 14).Radius(10).Children(func() {
					ui.Column(c).Gap(6).Children(func() {
						ui.Row(c).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
							ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
								ui.Text(c, pr.Name).FontSize(13.5).FontWeight(600).TextColor(tk.Text)
								display.Tag(c, pr.Protocol, display.TagProps{Size: theme.Small})
								if pr.IsDefault {
									display.Tag(c, "当前默认", display.TagProps{Color: display.TagSuccess, Size: theme.Small})
								}
							})
							ui.Row(c).Gap(6).Children(func() {
								if !pr.IsDefault {
									if action.Button(c, "设为默认", action.ButtonProps{Size: theme.Small}).Clicked() {
										id := pr.ID
										a.runAction(func(ctx context.Context) { a.Store.SetDefaultLLMProvider(ctx, id) })
									}
								}
								if action.Button(c, "删除", action.ButtonProps{Variant: action.Text, Size: theme.Small}).Clicked() {
									id := pr.ID
									a.runAction(func(ctx context.Context) { a.Store.DeleteLLMProvider(ctx, id) })
								}
							})
						})
						keyInfo := "免密钥/本地"
						if pr.HasAPIKey {
							keyInfo = pr.APIKeyHint
						}
						ui.Text(c, fmt.Sprintf("%s · 默认模型: %s · 密钥: %s", pr.BaseURL, pr.DefaultModel, keyInfo)).
							FontSize(11.5).TextColor(tk.TextSecondary)
					})
				})
			}
		})
	}

	layout.Block(c, layout.BlockProps{Variant: layout.BlockOutlined}).Padding(16).Radius(12).Children(func() {
		ui.Column(c).Gap(10).Children(func() {
			ui.Text(c, "新增 / 更新 LLM API 配置").FontSize(13.5).FontWeight(600).TextColor(tk.Text)
			ui.Text(c, "密钥由后端加密落盘，绝不同步进入 Obsidian Vault 或统一黑板").FontSize(12).TextColor(tk.TextSecondary)

			ui.Row(c).Gap(6).Children(func() {
				for _, preset := range llmPresets {
					ps := preset
					if action.Button(c.Key("preset-"+ps.Label), ps.Label, action.ButtonProps{Size: theme.Small}).Clicked() {
						a.llmEditingID = ""
						a.llmName = ps.Label
						a.llmProtocolIdx = ps.ProtocolIdx
						a.llmBaseURL = ps.BaseURL
						a.llmDefaultModel = ps.DefaultModel
						a.llmExtraModels = ps.Models
						a.llmAPIKey = ""
					}
				}
			})

			field.Input(c, &a.llmName, field.InputProps{Placeholder: "显示名称，如 DeepSeek / Anthropic"})
			action.Segmented(c, &a.llmProtocolIdx, llmProtocolLabels, action.SegmentedProps{Size: theme.Small})
			field.Input(c, &a.llmBaseURL, field.InputProps{Placeholder: "API 端点 Base URL"})
			field.InputPassword(c, &a.llmAPIKey, field.InputProps{Placeholder: "API Key（本机 Ollama 可留空）"})
			field.Input(c, &a.llmDefaultModel, field.InputProps{Placeholder: "默认模型 ID，如 claude-sonnet-4-5 / deepseek-chat"})
			field.Input(c, &a.llmExtraModels, field.InputProps{Placeholder: "可用模型列表（逗号分隔）"})

			if probe != nil {
				at := feedback.Success
				if !probe.OK {
					at = feedback.Error
				}
				feedback.Alert(c, probe.Message, feedback.AlertProps{Type: at, Variant: feedback.Soft})
			}

			ui.Row(c).Gap(8).Justify(ui.End).Children(func() {
				testLabel := "测试连接并拉取模型"
				if probing {
					testLabel = "探测中..."
				}
				if action.Button(c, testLabel, action.ButtonProps{Size: theme.Small}).Disabled(probing).Clicked() {
					proto := llmProtocols[a.llmProtocolIdx]
					base, key, model := a.llmBaseURL, a.llmAPIKey, a.llmDefaultModel
					a.runAction(func(ctx context.Context) { a.Store.TestLLMProvider(ctx, proto, base, key, model) })
				}
				if action.Button(c, "保存并立即生效", action.ButtonProps{Variant: action.Primary, Size: theme.Small}).Clicked() {
					models := make([]string, 0)
					for _, part := range strings.Split(a.llmExtraModels, ",") {
						if s := strings.TrimSpace(part); s != "" {
							models = append(models, s)
						}
					}
					in := client.LlmProviderUpsertInput{
						ID:           a.llmEditingID,
						Name:         a.llmName,
						Protocol:     llmProtocols[a.llmProtocolIdx],
						BaseURL:      a.llmBaseURL,
						APIKey:       strings.TrimSpace(a.llmAPIKey),
						Models:       models,
						DefaultModel: a.llmDefaultModel,
						SetAsDefault: true,
					}
					a.llmAPIKey = ""
					a.runAction(func(ctx context.Context) { _ = a.Store.SaveLLMProvider(ctx, in) })
				}
			})
		})
	})
}

func (a *App) renderConnectionSettings(c *ui.Context, tk *theme.Tokens, info *client.ServerSettingsInfo, connStatus, connErr string, outbox int) {
	layout.Block(c, layout.BlockProps{Variant: layout.BlockOutlined}).Padding(16).Radius(12).Children(func() {
		ui.Column(c).Gap(12).Children(func() {
			rt := "未检测"
			edgeSummary := "无在线节点"
			if info != nil {
				rt = info.Runtime
				if len(info.OnlineEdgeNodes) > 0 {
					edgeSummary = strings.Join(info.OnlineEdgeNodes, ", ")
				}
			}
			ui.Row(c).Gap(6).Children(func() {
				col := display.TagWarning
				if connStatus == "connected" {
					col = display.TagSuccess
				}
				display.Tag(c, "后端: "+rt, display.TagProps{Color: col, Size: theme.Small})
				display.Tag(c, "Edge 节点: "+edgeSummary, display.TagProps{Size: theme.Small})
				display.Tag(c, fmt.Sprintf("待补发队列: %d", outbox), display.TagProps{Size: theme.Small})
			})
			if connErr != "" {
				feedback.Alert(c, connErr, feedback.AlertProps{Type: feedback.Error, Variant: feedback.Soft})
			}
			ui.Row(c).Gap(6).Children(func() {
				if action.Button(c, "本机 Bun (7421)", action.ButtonProps{Size: theme.Small}).Clicked() {
					a.endpointDraft = "http://127.0.0.1:7421"
				}
				if action.Button(c, "Cloudflare Workers", action.ButtonProps{Size: theme.Small}).Clicked() {
					a.endpointDraft = "https://pipa-v2.workers.dev"
				}
			})
			field.Input(c, &a.endpointDraft, field.InputProps{Placeholder: "http://127.0.0.1:7421 或 https://..."})
			field.InputPassword(c, &a.tokenDraft, field.InputProps{Placeholder: "Bearer Token (MASTER_SECRET，可选)"})
			ui.Row(c).Gap(8).Justify(ui.End).Children(func() {
				if action.Button(c, fmt.Sprintf("补发离线队列 (%d)", outbox), action.ButtonProps{Size: theme.Small}).Clicked() {
					a.runAction(func(ctx context.Context) { a.Store.FlushOutboxNow(ctx) })
				}
				if action.Button(c, "保存并重连", action.ButtonProps{Variant: action.Primary, Size: theme.Small}).Clicked() {
					ep, tok := a.endpointDraft, a.tokenDraft
					a.runAction(func(ctx context.Context) { a.Store.Reconnect(ctx, ep, tok) })
				}
			})
		})
	})
}

func (a *App) renderAppearanceSettings(c *ui.Context, tk *theme.Tokens) {
	layout.Block(c, layout.BlockProps{Variant: layout.BlockOutlined}).Padding(16).Radius(12).Children(func() {
		ui.Row(c).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
			ui.Column(c).Gap(3).Children(func() {
				ui.Text(c, "主题外观（Lobe MyGo · @lobehub/ui 令牌）").FontSize(13.5).FontWeight(600).TextColor(tk.Text)
				ui.Text(c, "支持跟随系统、纸白亮色与 OLED 纯黑深色，实时切换原生 GPU 渲染外观").FontSize(12).TextColor(tk.TextSecondary)
			})
			prev := a.themeChoice
			action.Segmented(c, &a.themeChoice, []string{"跟随系统", "浅色", "深色"}, action.SegmentedProps{Size: theme.Small})
			if a.themeChoice != prev {
				switch a.themeChoice {
				case 1:
					mygo.Theme.SetSource(mygo.ThemeLight)
				case 2:
					mygo.Theme.SetSource(mygo.ThemeDark)
				default:
					mygo.Theme.SetSource(mygo.ThemeSystem)
				}
			}
		})
	})
}
