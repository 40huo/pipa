// Now 首页：Action Gates 待拍板审批流 + Project Pulse 项目脉冲 + Omni-Capture 随手抛速记条
import { Scroll, signal, Text, View } from "nsh";
import {
  activeTab,
  gates,
  projects,
  resolveGate,
  selectProject,
  sendToProject,
} from "../client/store";
import {
  Badge,
  Button,
  Card,
  colors,
  ComposerInput,
  EmptyState,
  Press,
  radius,
  scrollbarTheme,
  Section,
  Status,
} from "../ui";

export function NowView() {
  const captureText = signal("");
  const sending = signal(false);

  const submitCapture = async () => {
    const text = captureText().trim();
    if (!text || sending()) return;
    sending.set(true);
    try {
      await sendToProject("personal-ops", text);
      captureText.set("");
      activeTab.set("projects");
    } finally {
      sending.set(false);
    }
  };

  return (
    <View style={{ flex: 1, flexDirection: "column" }}>
      <Scroll style={{ flex: 1 }} scrollbar={scrollbarTheme}>
        <View style={{ padding: 20, gap: 20, maxWidth: 920 }}>
          {/* 1. Action Gates（待拍板审批流） */}
          <Section
            title="待你拍板（Action Gates）"
            note="所有对外不可逆动作均在此锁定参数等待一键确认"
            right={
              <Badge
                label={`${gates().length} 项待审`}
                tone={gates().length > 0 ? "warn" : "neutral"}
              />
            }
          >
            <If
              when={gates().length > 0}
              else={
                <EmptyState
                  icon="circle-check"
                  title="当前无待审批动作"
                  description="各项目主管正在 L0/L1 边界内平稳推进，需要拍板时会第一时间推送至此。"
                />
              }
            >
              <View style={{ gap: 10 }}>
                <Each of={gates()}>
                  {(gate) => (
                    <View testID={`gate-card-${gate().id}`}>
                      <Card style={{ padding: 14, gap: 10, borderRadius: radius.card }}>
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                          }}
                        >
                          <Text style={{ fontSize: 14, fontWeight: "600", color: colors.text }}>
                            {gate().title}
                          </Text>
                          <Badge
                            label={gate().kind === "approve" ? "L2 审批" : "L3 接管"}
                            tone="warn"
                          />
                        </View>
                        <Text style={{ fontSize: 13, color: colors.muted, lineHeight: 19 }}>
                          {gate().preview}
                        </Text>
                        <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
                          <Button
                            testID={`gate-reject-${gate().id}`}
                            label="拒绝"
                            variant="ghost"
                            size="small"
                            onPress={() => void resolveGate(gate(), "rejected")}
                          />
                          <Button
                            testID={`gate-approve-${gate().id}`}
                            label="一键批准"
                            variant="accent"
                            size="small"
                            onPress={() => void resolveGate(gate(), "approved")}
                          />
                        </View>
                      </Card>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </Section>

          {/* 2. Project Pulse（项目脉冲卡片） */}
          <Section title="项目脉冲（Projects）" note="每个项目仅由唯一主管向你汇报核心进展">
            <View style={{ gap: 10 }}>
              <Each of={projects()}>
                {(proj) => (
                  <Press
                    testID={`pulse-project-${proj().id}`}
                    onPress={() => {
                      void selectProject(proj().id);
                      activeTab.set("projects");
                    }}
                  >
                    <Card style={{ padding: 14, gap: 6, borderRadius: radius.card }}>
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                        }}
                      >
                        <Text style={{ fontSize: 14, fontWeight: "600", color: colors.text }}>
                          {proj().title}
                        </Text>
                        <Status label="活跃" tone="up" />
                      </View>
                      <Text style={{ fontSize: 13, color: colors.muted, lineHeight: 19 }}>
                        {proj().pulseText || "等待下一步指令"}
                      </Text>
                    </Card>
                  </Press>
                )}
              </Each>
            </View>
          </Section>
        </View>
      </Scroll>

      {/* 3. Omni-Capture 底部常驻随手抛速记条 */}
      <View
        style={{
          padding: 12,
          borderTopWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface,
          flexDirection: "row",
          gap: 8,
          alignItems: "center",
        }}
      >
        <View style={{ flex: 1 }}>
          <ComposerInput
            testID="omni-capture-input"
            value={captureText()}
            onChange={(v) => captureText.set(v)}
            placeholder="随手吩咐一句（如：今晚3点到明早10点每小时监控BTC走势）..."
            onSubmit={() => void submitCapture()}
          />
        </View>
        <Button
          testID="omni-capture-send"
          label={sending() ? "发送中" : "发送"}
          variant="accent"
          onPress={() => void submitCapture()}
        />
      </View>
    </View>
  );
}
