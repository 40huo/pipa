package appui

import (
	"context"
	"testing"

	"github.com/egoist/mygo/ui"

	"github.com/40huo/pipa/src/app/client"
)

func TestPipaV2LobeMyGoShellNavigationAndActions(t *testing.T) {
	store := client.NewStore(client.NewFixtureTransport())
	store.Bootstrap(context.Background())
	defer store.Close()

	app := NewApp(store)
	app.SyncMode = true

	tester := ui.NewTester(app.Root, 1280, 820)

	// 1. Now 首页展示 Action Gate 与项目脉冲
	if _, ok := tester.Find("send_email · 新宿希尔顿延迟入住确认函"); !ok {
		t.Fatalf("Now 首页未渲染待审批 Action Gate")
	}
	if _, ok := tester.Find("Personal Ops"); !ok {
		t.Fatalf("Now 首页未渲染项目脉冲")
	}

	// 2. 点击「一键批准」-> 待决清空并折叠为「✓ 已批准」
	if err := tester.Click("一键批准"); err != nil {
		t.Fatalf("点击一键批准失败: %v", err)
	}
	if _, ok := tester.Find("✓ 已批准"); !ok {
		t.Fatalf("批准后未折叠为已批准摘要")
	}

	// 3. 切换至「定时与节律」视图
	if err := tester.Click("定时与节律"); err != nil {
		t.Fatalf("切换定时视图失败: %v", err)
	}
	if _, ok := tester.Find("夜间每小时监控 BTC 走势并收官复盘"); !ok {
		t.Fatalf("定时视图未渲染 BTC 夜间监控日程")
	}

	// 4. 切换至「统一黑板」视图并验证正文
	if err := tester.Click("统一黑板"); err != nil {
		t.Fatalf("切换黑板视图失败: %v", err)
	}
	if _, ok := tester.Find("BTC 夜间监控日志 (2026-12-12)"); !ok {
		t.Fatalf("黑板视图未渲染条目")
	}

	// 5. 切换至「Live 沙箱」并触发 Teach-a-Task 录制
	if err := tester.Click("Live 沙箱"); err != nil {
		t.Fatalf("切换 Live 视图失败: %v", err)
	}
	if err := tester.Click("Teach a Task（开始示教录制）"); err != nil {
		t.Fatalf("触发示教录制失败: %v", err)
	}
	if _, ok := tester.Find("结束示教并沉淀 Skill"); !ok {
		t.Fatalf("示教录制状态未切换")
	}

	// 6. 点击项目进入「项目指挥舱」验证 X 光面板
	if err := tester.Click("Personal Ops"); err != nil {
		t.Fatalf("打开项目指挥舱失败: %v", err)
	}
	if _, ok := tester.Find("X 光透视"); !ok {
		t.Fatalf("项目指挥舱未渲染 X 光透视面板")
	}

	// 7. 打开「设置中心」并测试模型探测
	if err := tester.Click("Anthropic 官方 / claude-sonnet-4-5"); err != nil {
		t.Fatalf("打开设置中心失败: %v", err)
	}
	if err := tester.Click("测试连接并拉取模型"); err != nil {
		t.Fatalf("点击测试连接失败: %v", err)
	}
	if _, ok := tester.Find("连接探测成功（36ms），发现 2 个可用模型"); !ok {
		t.Fatalf("模型连接探测结果未渲染")
	}
}
