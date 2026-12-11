// Live 实时沙箱与示教台：如实反映远端流连接状态，仅在接入真实 WebRTC 流时允许 L3 接管
import { Scroll, Text, View } from "nsh";
import {
  liveState,
  recordingTeach,
  refreshLive,
  takeoverActive,
  toggleTeachRecording,
} from "../client/store";
import { Badge, Button, Card, colors, radius, scrollbarTheme, Section, Status } from "../ui";

export function LiveView() {
  const canTakeover = () => Boolean(liveState().available && liveState().streamConnected);

  return (
    <Scroll style={{ flex: 1 }} scrollbar={scrollbarTheme}>
      <View style={{ padding: 20, gap: 20, maxWidth: 920 }}>
        <Section
          title="云端沙箱实时视图（Live Takeover）"
          note="仅在接入真实远端浏览器流后开放键鼠接管；Teach-a-Task 轨迹录制可独立使用"
          right={
            <Status
              label={canTakeover() ? `实时流已连接 · ${liveState().mode}` : "未连接远端浏览器流"}
              tone={canTakeover() ? "up" : "neutral"}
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
                paddingHorizontal: 20,
                gap: 8,
              }}
            >
              <Text style={{ fontSize: 14, fontWeight: "600", color: colors.text }}>
                {takeoverActive() && canTakeover()
                  ? "L3 人工接管已开启（WebRTC 实时控制通道）"
                  : recordingTeach()
                    ? "正在录制 Teach-a-Task 操作轨迹至 bb://scratch/..."
                    : canTakeover()
                      ? `沙箱实时流就绪 · ${liveState().sandboxId}`
                      : "尚未接入远端 WebRTC 实时浏览器沙箱"}
              </Text>
              <If when={Boolean(liveState().note)}>
                <Text style={{ fontSize: 12, color: colors.muted }}>{liveState().note ?? ""}</Text>
              </If>
              <Badge
                label={
                  takeoverActive() && canTakeover()
                    ? "接管中"
                    : recordingTeach()
                      ? "示教录制中"
                      : canTakeover()
                        ? "旁观模式"
                        : "仅轨迹录制可用"
                }
                tone={takeoverActive() || recordingTeach() ? "warn" : "neutral"}
              />
            </View>

            <View style={{ flexDirection: "row", gap: 10 }}>
              <Button
                testID="live-takeover-btn"
                label={
                  !canTakeover()
                    ? "接管控制（需接入远端浏览器流）"
                    : takeoverActive()
                      ? "交回 Agent 继续执行"
                      : "接管控制 (L3 Takeover)"
                }
                variant={takeoverActive() && canTakeover() ? "accent" : "primary"}
                disabled={!canTakeover()}
                onPress={() => {
                  if (!canTakeover()) return;
                  const next = !takeoverActive();
                  takeoverActive.set(next);
                  if (next) recordingTeach.set(false);
                }}
              />
              <Button
                testID="live-teach-btn"
                label={recordingTeach() ? "结束示教并沉淀 Skill" : "Teach a Task（轨迹示教）"}
                variant="secondary"
                onPress={() => void toggleTeachRecording()}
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
