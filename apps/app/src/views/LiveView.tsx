// Live 实时沙箱与示教台：L3 实时接管（过 2FA/验证码）与 Teach-a-Task 录制控制
import { Scroll, Text, View } from "nsh";
import { liveState, recordingTeach, refreshLive, takeoverActive } from "../client/store";
import { Badge, Button, Card, colors, radius, scrollbarTheme, Section, Status } from "../ui";

export function LiveView() {
  return (
    <Scroll style={{ flex: 1 }} scrollbar={scrollbarTheme}>
      <View style={{ padding: 20, gap: 20, maxWidth: 920 }}>
        <Section
          title="云端沙箱实时视图（Live Takeover）"
          note="遇到验证码、2FA 或复杂人工确认时一键接管操作，完成后交回 Agent 续跑"
          right={
            <Status
              label={liveState().available ? `就绪 · ${liveState().mode}` : "待绑定容器"}
              tone={liveState().available ? "up" : "neutral"}
            />
          }
        >
          <Card style={{ padding: 18, gap: 14, borderRadius: radius.card }}>
            <View
              style={{
                height: 220,
                borderRadius: radius.control,
                backgroundColor: colors.inset,
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
              }}
            >
              <Text style={{ fontSize: 14, fontWeight: "600", color: colors.text }}>
                {takeoverActive()
                  ? "当前处于 L3 人工接管控制中（键鼠/触控直通沙箱）"
                  : recordingTeach()
                    ? "正在录制 Teach-a-Task 操作轨迹至 bb://scratch/..."
                    : `沙箱画布 · ${liveState().sandboxId}`}
              </Text>
              <Badge
                label={takeoverActive() ? "接管中" : recordingTeach() ? "示教录制中" : "旁观模式"}
                tone={takeoverActive() || recordingTeach() ? "warn" : "neutral"}
              />
            </View>

            <View style={{ flexDirection: "row", gap: 10 }}>
              <Button
                testID="live-takeover-btn"
                label={takeoverActive() ? "交回 Agent 继续执行" : "接管控制 (L3 Takeover)"}
                variant={takeoverActive() ? "accent" : "primary"}
                onPress={() => {
                  const next = !takeoverActive();
                  takeoverActive.set(next);
                  if (next) recordingTeach.set(false);
                }}
              />
              <Button
                testID="live-teach-btn"
                label={recordingTeach() ? "结束示教并沉淀 Skill" : "Teach a Task（录屏示教）"}
                variant="secondary"
                onPress={() => {
                  const next = !recordingTeach();
                  recordingTeach.set(next);
                  if (next) takeoverActive.set(false);
                }}
              />
              <Button
                testID="live-refresh-btn"
                label="刷新状态"
                variant="ghost"
                onPress={() => void refreshLive()}
              />
            </View>
          </Card>
        </Section>
      </View>
    </Scroll>
  );
}
