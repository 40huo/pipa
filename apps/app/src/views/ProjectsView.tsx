// Projects 项目指挥舱：项目主管纯净直连对话 + 可折叠 X 光面板（任务列表）
import { Scroll, signal, Text, View } from "nsh";
import {
  createProject,
  createTaskInCurrentProject,
  projectMessages,
  projects,
  projectTasks,
  selectedProject,
  selectedProjectId,
  selectProject,
  sendToProject,
  toggleTaskDone,
  xrayOpen,
} from "../client/store";
import {
  Badge,
  Button,
  Card,
  colors,
  ComposerInput,
  Field,
  Markdown,
  Press,
  radius,
  scrollbarTheme,
} from "../ui";

export function ProjectsView(props: { compact?: boolean }) {
  const draft = signal("");
  const newProjTitle = signal("");
  const newTaskTitle = signal("");

  const sendMsg = async () => {
    const t = draft().trim();
    if (!t) return;
    draft.set("");
    await sendToProject(selectedProjectId(), t);
  };

  return (
    <View style={{ flex: 1, flexDirection: props.compact ? "column" : "row" }}>
      {/* 项目切换条 */}
      <View
        style={{
          width: props.compact ? "100%" : 220,
          borderRightWidth: props.compact ? 0 : 1,
          borderBottomWidth: props.compact ? 1 : 0,
          borderColor: colors.border,
          padding: 12,
          gap: 8,
          backgroundColor: colors.sidebar,
        }}
      >
        <Text style={{ fontSize: 12, fontWeight: "600", color: colors.muted }}>项目列表</Text>
        <View style={{ gap: 4 }}>
          <Each of={projects()}>
            {(proj) => (
              <Press
                testID={`proj-item-${proj().id}`}
                onPress={() => void selectProject(proj().id)}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 7,
                  borderRadius: radius.control,
                  backgroundColor:
                    selectedProjectId() === proj().id ? colors.raised : "transparent",
                }}
              >
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: selectedProjectId() === proj().id ? "600" : "400",
                    color: colors.text,
                  }}
                >
                  {proj().title}
                </Text>
              </Press>
            )}
          </Each>
        </View>
        <View style={{ flexDirection: "row", gap: 6, marginTop: 4 }}>
          <View style={{ flex: 1 }}>
            <Field
              testID="new-project-input"
              value={newProjTitle()}
              onChange={(v) => newProjTitle.set(v)}
              placeholder="新建项目..."
            />
          </View>
          <Button
            testID="new-project-btn"
            label="+"
            size="small"
            variant="secondary"
            onPress={() => {
              const t = newProjTitle();
              newProjTitle.set("");
              void createProject(t);
            }}
          />
        </View>
      </View>

      {/* 主管直连对话流 */}
      <View style={{ flex: 1, flexDirection: "column", minWidth: 0 }}>
        <View
          style={{
            paddingHorizontal: 16,
            paddingVertical: 10,
            borderBottomWidth: 1,
            borderColor: colors.border,
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <Text style={{ fontSize: 15, fontWeight: "600", color: colors.text }}>
            {selectedProject()?.title ?? "选择项目"}
          </Text>
          <Button
            testID="toggle-xray-btn"
            label={xrayOpen() ? "隐藏任务面板" : "透视任务"}
            size="small"
            variant="ghost"
            onPress={() => xrayOpen.set(!xrayOpen())}
          />
        </View>

        <Scroll style={{ flex: 1 }} scrollbar={scrollbarTheme}>
          <View style={{ padding: 16, gap: 12 }}>
            <Each of={projectMessages()}>
              {(msg) => (
                <Card
                  style={{
                    padding: 12,
                    borderRadius: radius.card,
                    backgroundColor: msg().role === "user" ? colors.raised : colors.surface,
                  }}
                >
                  <Text style={{ fontSize: 11, color: colors.muted, marginBottom: 4 }}>
                    {msg().role === "user" ? "你" : "项目主管"}
                  </Text>
                  <Markdown md={msg().text} compact />
                </Card>
              )}
            </Each>
          </View>
        </Scroll>

        <View
          style={{
            padding: 12,
            borderTopWidth: 1,
            borderColor: colors.border,
            flexDirection: "row",
            gap: 8,
            alignItems: "center",
          }}
        >
          <View style={{ flex: 1 }}>
            <ComposerInput
              testID="project-chat-input"
              value={draft()}
              onChange={(v) => draft.set(v)}
              placeholder="直接对本项目主管下达指令（支持中途纠偏）..."
              onSubmit={() => void sendMsg()}
            />
          </View>
          <Button
            testID="project-chat-send"
            label="发送"
            variant="accent"
            onPress={() => void sendMsg()}
          />
        </View>
      </View>

      {/* 可折叠 X 光任务透视面板（桌面端右侧栏） */}
      <If when={!props.compact && xrayOpen()}>
        <View
          style={{
            width: 260,
            borderLeftWidth: 1,
            borderColor: colors.border,
            padding: 12,
            gap: 10,
            backgroundColor: colors.sidebar,
          }}
        >
          <Text style={{ fontSize: 12, fontWeight: "600", color: colors.muted }}>
            {`项目任务 (${projectTasks().length})`}
          </Text>
          <View style={{ gap: 6 }}>
            <Each of={projectTasks()}>
              {(task) => (
                <Press
                  testID={`task-item-${task().id}`}
                  onPress={() => void toggleTaskDone(task())}
                >
                  <Card style={{ padding: 10, gap: 4, borderRadius: radius.control }}>
                    <Text style={{ fontSize: 13, color: colors.text }}>{task().title}</Text>
                    <Badge
                      label={task().status}
                      tone={
                        task().status === "done"
                          ? "up"
                          : task().status === "running"
                            ? "accent"
                            : "neutral"
                      }
                    />
                  </Card>
                </Press>
              )}
            </Each>
          </View>
          <View style={{ flexDirection: "row", gap: 6 }}>
            <View style={{ flex: 1 }}>
              <Field
                testID="new-task-input"
                value={newTaskTitle()}
                onChange={(v) => newTaskTitle.set(v)}
                placeholder="新增任务..."
              />
            </View>
            <Button
              testID="new-task-btn"
              label="+"
              size="small"
              variant="secondary"
              onPress={() => {
                const t = newTaskTitle();
                newTaskTitle.set("");
                void createTaskInCurrentProject(t);
              }}
            />
          </View>
        </View>
      </If>
    </View>
  );
}
