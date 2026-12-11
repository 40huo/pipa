// Schedules 定时与脉冲视图：一等公民活人感定时管理（含起止窗 [startAt, endAt]）
import { Scroll, signal, Text, View } from "nsh";
import { createSchedule, schedules, toggleScheduleStatus } from "../client/store";
import {
  Badge,
  Button,
  Card,
  colors,
  EmptyState,
  Field,
  radius,
  scrollbarTheme,
  Section,
} from "../ui";

function fmtTime(ms: number | null): string {
  if (!ms) return "—";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function SchedulesView() {
  const title = signal("");
  const expr = signal("1h");
  const startAt = signal("");
  const endAt = signal("");
  const prompt = signal("");

  const handleCreate = async () => {
    if (!title().trim()) return;
    await createSchedule({
      title: title(),
      expr: expr(),
      startAt: startAt(),
      endAt: endAt(),
      wakePrompt: prompt() || title(),
    });
    title.set("");
    prompt.set("");
  };

  return (
    <Scroll style={{ flex: 1 }} scrollbar={scrollbarTheme}>
      <View style={{ padding: 20, gap: 20, maxWidth: 920 }}>
        <Section title="新建主动定时 / 持续监控" note="支持起止窗口与整点网格防漂移，到截止时间自动收官">
          <Card style={{ padding: 14, gap: 10, borderRadius: radius.card }}>
            <Field
              testID="sched-title-input"
              value={title()}
              onChange={(v) => title.set(v)}
              placeholder="标题（如：今晚 3 点到明早 10 点每小时监控 BTC）"
            />
            <View style={{ flexDirection: "row", gap: 8 }}>
              <View style={{ width: 96 }}>
                <Field
                  testID="sched-expr-input"
                  value={expr()}
                  onChange={(v) => expr.set(v)}
                  placeholder="间隔如 1h"
                />
              </View>
              <View style={{ flex: 1 }}>
                <Field
                  testID="sched-start-input"
                  value={startAt()}
                  onChange={(v) => startAt.set(v)}
                  placeholder="可选开始 ISO，如 2026-12-12T03:00:00+08:00"
                />
              </View>
              <View style={{ flex: 1 }}>
                <Field
                  testID="sched-end-input"
                  value={endAt()}
                  onChange={(v) => endAt.set(v)}
                  placeholder="可选结束 ISO，如 2026-12-12T10:00:00+08:00"
                />
              </View>
            </View>
            <Field
              testID="sched-prompt-input"
              value={prompt()}
              onChange={(v) => prompt.set(v)}
              placeholder="到点唤醒指令（如：抓取 BTC 走势写黑板，暴跌超 5% 强推）"
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
              <Button
                testID="sched-create-btn"
                label="创建定时日程"
                variant="accent"
                size="small"
                onPress={() => void handleCreate()}
              />
            </View>
          </Card>
        </Section>

        <Section title="活跃与历史日程" note="Cloudflare DO Alarm 多路复用驱动，休眠期零算力消耗">
          <If
            when={schedules().length > 0}
            else={
              <EmptyState
                icon="clock"
                title="暂无定时日程"
                description="你可以在上方表单创建，或在对话中直接用自然语言吩咐项目主管排期。"
              />
            }
          >
            <View style={{ gap: 10 }}>
              <Each of={schedules()}>
                {(sched) => (
                  <View testID={`sched-card-${sched().id}`}>
                    <Card style={{ padding: 14, gap: 6, borderRadius: radius.card }}>
                      <View
                        style={{
                          flexDirection: "row",
                          justifyContent: "space-between",
                          alignItems: "center",
                        }}
                      >
                        <Text style={{ fontSize: 14, fontWeight: "600", color: colors.text }}>
                          {sched().title}
                        </Text>
                        <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                          <Badge
                            label={sched().status}
                            tone={sched().status === "active" ? "up" : "neutral"}
                          />
                          <Button
                            testID={`sched-toggle-${sched().id}`}
                            label={sched().status === "active" ? "暂停" : "恢复"}
                            size="small"
                            variant="ghost"
                            onPress={() => void toggleScheduleStatus(sched())}
                          />
                        </View>
                      </View>
                      <Text style={{ fontSize: 12, color: colors.muted }}>
                        {`${sched().kind} (${sched().expr}) · ${sched().timezone} · 起止 ${fmtTime(sched().startAt)} ~ ${fmtTime(sched().endAt)} · 已跑 ${sched().runsCount} 次 · 下次 ${fmtTime(sched().nextFireAt)}`}
                      </Text>
                    </Card>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </Section>
      </View>
    </Scroll>
  );
}
