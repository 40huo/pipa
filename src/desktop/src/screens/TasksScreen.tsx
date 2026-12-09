import { effect, Scroll, signal, Text, untracked, View } from "nsh";
import { PipaPlatform } from "pipa-native";
import {
  abortTask,
  artifactPreviews,
  createTask,
  dispatchTask,
  exportTaskArtifact,
  loadArtifactPreview,
  newTaskModalOpen,
  selectedTaskId,
  selectTask,
  sendWorkerMessage,
  snapshot,
  taskDetail,
  taskTranscript,
  updateTaskOptions,
  updateTaskStatus,
  workerLive,
} from "../client/store";
import { WriteOutcomeUnknown } from "../client/transport";
import { STATUS_LABEL, STATUSES, type TaskView } from "../client/types";
import {
  Badge,
  Button,
  Card,
  colors,
  confirmAlert,
  Dialog,
  EmptyState,
  Field,
  Icon,
  isTerminal,
  Markdown,
  Press,
  radius,
  scrollbarTheme,
  Segmented,
  Select,
  type SelectOption,
  TabBar,
  tints,
  toast,
  Toggle,
  type Tone,
  Well,
} from "../ui";

import { TaskArchiveButton } from "./TaskArchiveButton";

type TaskFilter = "all" | "running" | "review" | "waiting" | "ready" | "done";
type DetailTab = "exec" | "note" | "artifacts";

const FILTER_OPTIONS: { value: TaskFilter; label: string }[] = isTerminal
  ? [
      { value: "all", label: "全部" },
      { value: "running", label: "进行" },
      { value: "review", label: "待审" },
      { value: "waiting", label: "等待" },
      { value: "ready", label: "待做" },
      { value: "done", label: "完成" },
    ]
  : [
      { value: "all", label: "全部" },
      { value: "running", label: "进行中" },
      { value: "review", label: "待验收" },
      { value: "waiting", label: "等回答" },
      { value: "ready", label: "待做" },
      { value: "done", label: "已完成" },
    ];

const DETAIL_TABS: { value: DetailTab; label: string }[] = [
  { value: "exec", label: "执行与转录" },
  { value: "note", label: "任务笔记" },
  { value: "artifacts", label: "交付产物" },
];

function statusTone(status: string): Tone {
  switch (status) {
    case "running":
      return "accent";
    case "review":
      return "info";
    case "waiting":
      return "warn";
    case "done":
      return "up";
    case "failed":
    case "blocked":
      return "danger";
    default:
      return "neutral";
  }
}

export function TasksScreen() {
  const filter = signal<TaskFilter>("all");
  const search = signal("");
  const detailTab = signal<DetailTab>("exec");
  const workerNote = signal("");
  const selectedArtifact = signal<string | null>(null);

  const newTitle = signal("");
  const newPriority = signal("P2");
  const newRole = signal("");
  const newInstructions = signal("");
  const newDispatchNow = signal(true);
  const newAllowWorkerDone = signal(false);
  const creating = signal(false);
  const updatingOptions = signal(false);

  const dispatchOpen = signal(false);
  const dispatchRole = signal("coder");
  const dispatchInstructions = signal("");
  const dispatching = signal(false);

  const exportTarget = signal<{ taskId: string; path: string } | null>(null);
  const exportPathInput = signal("");
  const exporting = signal(false);

  const requestExportArtifact = (taskId: string, artPath: string) => {
    if (isTerminal) {
      const name = artPath.split("/").pop() || "artifact.txt";
      exportPathInput.set(`~/Downloads/${name}`);
      exportTarget.set({ taskId, path: artPath });
      return;
    }
    void exportTaskArtifact(taskId, artPath).then((res) => {
      if (res.savedPath) void PipaPlatform.revealInFinder(res.savedPath);
    });
  };

  const confirmTerminalExport = async () => {
    const target = exportTarget();
    const dest = exportPathInput().trim();
    if (!target || exporting()) return;
    if (!dest) {
      void toast({ kind: "warning", title: "请输入导出目标路径" });
      return;
    }
    exporting.set(true);
    try {
      await exportTaskArtifact(target.taskId, target.path, dest);
      exportTarget.set(null);
    } catch (err) {
      void toast({ kind: "error", title: "导出失败", description: err instanceof Error ? err.message : String(err) });
    } finally {
      exporting.set(false);
    }
  };

  const filteredTasks = (): TaskView[] => {
    const q = search().trim().toLowerCase();
    const f = filter();
    return (snapshot()?.tasks ?? []).filter((t) => {
      if (f !== "all" && t.status !== f) return false;
      if (q && !`${t.id} ${t.title} ${t.role ?? ""}`.toLowerCase().includes(q)) return false;
      return true;
    });
  };

  const currentTask = (): TaskView | null => {
    const id = selectedTaskId();
    const list = snapshot()?.tasks ?? [];
    if (id) {
      const found = list.find((t) => t.id === id);
      if (found) return found;
    }
    return filteredTasks()[0] ?? list[0] ?? null;
  };

  effect(() => {
    const t = currentTask();
    const sel = selectedTaskId();
    if (t && sel !== t.id) {
      untracked(() => {
        void selectTask(t.id);
      });
    }
  });

  const statusOptions: SelectOption[] = STATUSES.map((s) => ({
    value: s,
    label: `${STATUS_LABEL[s] ?? s} (${s})`,
  }));

  const roleOptions = (): SelectOption[] =>
    (snapshot()?.system.roles ?? []).map((r) => ({
      value: r.name,
      label: r.name,
      detail: r.description,
    }));

  const submitCreate = async () => {
    if (creating()) return;
    const title = newTitle().trim();
    if (!title) {
      void toast({ kind: "warning", title: "请输入任务标题" });
      return;
    }
    creating.set(true);
    try {
      await createTask({
        title,
        priority: newPriority(),
        role: newRole() || undefined,
        instructions: newInstructions().trim() || undefined,
        dispatch: newDispatchNow(),
        allowWorkerDone: newAllowWorkerDone(),
      });
      newTitle.set("");
      newRole.set("");
      newInstructions.set("");
      newAllowWorkerDone.set(false);
      newTaskModalOpen.set(false);
      void toast({ kind: "success", title: "已创建任务", description: title });
    } catch (err) {
      const unknown = err instanceof WriteOutcomeUnknown;
      if (unknown) newTaskModalOpen.set(false);
      void toast({
        kind: unknown ? "warning" : "error",
        title: unknown ? "建任务结果待确认" : "创建失败",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      creating.set(false);
    }
  };

  const submitDispatch = async () => {
    const task = currentTask();
    if (!task) return;
    dispatching.set(true);
    try {
      await dispatchTask(task.id, {
        role: dispatchRole(),
        instructions: dispatchInstructions().trim() || undefined,
      });
      dispatchInstructions.set("");
      dispatchOpen.set(false);
      void toast({ kind: "success", title: "已派工执行", description: `${task.id} · ${dispatchRole()}` });
    } catch (err) {
      void toast({ kind: "error", title: "派工失败", description: err instanceof Error ? err.message : String(err) });
    } finally {
      dispatching.set(false);
    }
  };

  const toggleAllowWorkerDone = async (id: string, nextValue: boolean) => {
    if (updatingOptions()) return;
    updatingOptions.set(true);
    try {
      await updateTaskOptions(id, nextValue);
      void toast({
        kind: "success",
        title: nextValue ? "已授权 Worker 直接完成" : "已恢复为默认待验收",
        description: nextValue ? "该任务及其子任务的 Worker 可直接将状态设为 done。" : "Worker 完成后将进入待验收（review），由人工确认。",
      });
    } catch (err) {
      void toast({ kind: "error", title: "更新授权失败", description: err instanceof Error ? err.message : String(err) });
    } finally {
      updatingOptions.set(false);
    }
  };

  const previewArtifact = async (taskId: string, relPath: string) => {
    selectedArtifact.set(relPath);
    try {
      await loadArtifactPreview(taskId, relPath);
    } catch (err) {
      void toast({ kind: "error", title: "预览产物失败", description: err instanceof Error ? err.message : String(err) });
    }
  };

  const activePreview = () => {
    const t = currentTask();
    const p = selectedArtifact();
    if (!t || !p) return null;
    return artifactPreviews()[`${t.id}:${p}`] ?? null;
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <View
        style={{
          paddingHorizontal: isTerminal ? 10 : 18,
          paddingVertical: isTerminal ? 6 : 10,
          borderBottomWidth: 1,
          borderBottomColor: colors.line,
          backgroundColor: colors.inset,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: isTerminal ? 8 : 12,
        }}
      >
        <Segmented options={FILTER_OPTIONS} value={filter()} onChange={(v) => filter.set(v)} size="small" />
        <View style={{ flexDirection: "row", alignItems: "center", gap: isTerminal ? 6 : 8 }}>
          <View style={{ width: isTerminal ? 140 : 200 }}>
            <Field
              testID="tasks-search-input"
              value={search()}
              placeholder={isTerminal ? "搜索任务…" : "搜索任务 ID / 标题…"}
              leading={<Icon name="search" size={14} tint={colors.muted} />}
              onChange={(v) => search.set(v)}
            />
          </View>
          <TaskArchiveButton />
          <Button
            testID="tasks-new-btn"
            label={isTerminal ? "新建" : "新建任务"}
            icon="plus"
            variant="primary"
            size={isTerminal ? "small" : "regular"}
            onPress={() => newTaskModalOpen.set(true)}
          />
        </View>
      </View>

      <View style={{ flex: 1, flexDirection: "row" }}>
        <View style={{ width: isTerminal ? 236 : 310, borderRightWidth: 1, borderRightColor: colors.line, backgroundColor: colors.inset }}>
          <Scroll style={{ flex: 1 }} scrollbar={scrollbarTheme}>
            <View style={{ padding: 10, gap: 6 }}>
              <If
                when={filteredTasks().length > 0}
                else={<EmptyState icon="tasks" title="无匹配任务" description="切换筛选状态或点击右上角“新建任务”。" />}
              >
                <Each of={filteredTasks()}>
                  {(item) => {
                    const isSelected = () => currentTask()?.id === item().id;
                    return (
                      <Press
                        testID={`task-row-${item().id}`}
                        onPress={() => void selectTask(item().id)}
                        style={{
                          padding: 10,
                          borderRadius: radius.inset,
                          borderWidth: 1,
                          borderColor: isSelected() ? colors.accent : colors.line,
                          backgroundColor: isSelected() ? tints.accent : colors.surface,
                          gap: 6,
                        }}
                      >
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                          <Text style={{ fontSize: 11, color: colors.faint, fontVariant: ["tabular-nums"] }}>{item().id}</Text>
                          <Badge label={STATUS_LABEL[item().status] ?? item().status} tone={statusTone(item().status)} />
                        </View>
                        <Text style={{ fontSize: 13, fontWeight: "500", color: colors.text, numberOfLines: 2 }}>
                          {item().title}
                        </Text>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                          <If when={item().priority}>
                            <Badge label={item().priority!} tone="neutral" />
                          </If>
                          <If when={item().role}>
                            <Text style={{ fontSize: 11, color: colors.muted }}>{item().role}</Text>
                          </If>
                          <If when={item().parent}>
                            <Badge label={`子任务 · ${item().parent}`} tone="info" />
                          </If>
                          <If when={item().subtasks}>
                            {(sub) => (
                              <Badge
                                label={`子任务 ${sub().done}/${sub().total}${sub().running > 0 ? ` · ${sub().running} 运行中` : ""}`}
                                tone={sub().running > 0 ? "accent" : sub().failed > 0 ? "danger" : "neutral"}
                              />
                            )}
                          </If>
                          <If when={item().allowWorkerDone}>
                            <Badge label="可自完成" tone="up" />
                          </If>
                        </View>
                      </Press>
                    );
                  }}
                </Each>
              </If>
            </View>
          </Scroll>
        </View>

        <Scroll style={{ flex: 1 }} scrollbar={scrollbarTheme}>
          <View style={{ padding: isTerminal ? 12 : 22, gap: isTerminal ? 12 : 16 }}>
            <If
              when={currentTask()}
              else={<EmptyState icon="tasks" title="选择一个任务" description="从左侧列表中选择任务以查看执行转录、笔记或交付产物。" />}
            >
              {(t) => (
                <View style={{ gap: 16 }}>
                  <Card
                    title={t().title}
                    subtitle={`${t().id} · ${taskDetail()?.path ?? ""}`}
                    right={<Badge label={STATUS_LABEL[t().status] ?? t().status} tone={statusTone(t().status)} />}
                  >
                    <If when={taskDetail()?.parent}>
                      {(p) => (
                        <Press
                          testID="task-parent-link"
                          onPress={() => void selectTask(p().id)}
                          style={{
                            paddingHorizontal: 10,
                            paddingVertical: 7,
                            borderRadius: radius.inset,
                            borderWidth: 1,
                            borderColor: colors.line,
                            backgroundColor: colors.inset,
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                          }}
                        >
                          <Text style={{ fontSize: 12, color: colors.accent }}>
                            ↑ 所属父任务：{p().id} · {p().title}
                          </Text>
                          <Badge label={STATUS_LABEL[p().status] ?? p().status} tone={statusTone(p().status)} />
                        </Press>
                      )}
                    </If>

                    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <Select
                          testID="task-status-select"
                          options={statusOptions}
                          value={t().status}
                          style={{ width: 170 }}
                          onChange={(nextStatus) => void updateTaskStatus(t().id, nextStatus)}
                        />
                        <Button
                          testID="task-dispatch-btn"
                          label="派工"
                          icon="play"
                          variant="secondary"
                          onPress={() => {
                            const roles = roleOptions();
                            if (t().role && roles.some((r) => r.value === t().role)) {
                              dispatchRole.set(t().role!);
                            } else if (roles.length > 0 && !roles.some((r) => r.value === dispatchRole())) {
                              dispatchRole.set(roles[0].value);
                            }
                            dispatchOpen.set(true);
                          }}
                        />
                        <If when={t().status === "running"}>
                          <Button
                            testID="task-abort-btn"
                            label="中止执行"
                            icon="stop"
                            variant="danger"
                            onPress={() => {
                              const id = t().id;
                              void confirmAlert({
                                title: `中止任务 ${id}？`,
                                description: "正在运行的 Worker 会立即停止当前轮次并将任务状态设为受阻。",
                                actions: [
                                  { id: "cancel", label: "保留运行", role: "cancel" },
                                  { id: "abort", label: "确认中止", role: "destructive" },
                                ],
                              }).then((res) => {
                                if (res.action === "abort") void abortTask(id);
                              });
                            }}
                          />
                        </If>
                      </View>

                      <TabBar
                        testID="task-detail-tabs"
                        options={DETAIL_TABS}
                        value={detailTab()}
                        onChange={(tab) => detailTab.set(tab)}
                      />
                    </View>

                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 10,
                        paddingTop: 8,
                        borderTopWidth: 1,
                        borderTopColor: colors.line,
                      }}
                    >
                      <View style={{ flex: 1, gap: 2 }}>
                        <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.text }}>
                          允许 Worker 直接完成（done）
                        </Text>
                        <Text style={{ fontSize: 11.5, color: colors.muted }}>
                          {(taskDetail()?.meta.id === t().id ? taskDetail()?.meta.allow_worker_done === true : t().allowWorkerDone === true)
                            ? "已在本任务开启（存入笔记 frontmatter，子任务自动继承）。"
                            : taskDetail()?.meta.id === t().id && taskDetail()?.effectiveAllowWorkerDone
                              ? "当前已继承父任务的直接完成授权；也可在此单独设置本任务开关。"
                              : "默认关闭：Worker 完成后进入待验收（review），由人手动确认完成。"}
                        </Text>
                      </View>
                      <Toggle
                        testID="task-allow-done-toggle"
                        value={taskDetail()?.meta.id === t().id ? taskDetail()?.meta.allow_worker_done === true : t().allowWorkerDone === true}
                        disabled={updatingOptions()}
                        label="允许 Worker 直接完成"
                        onChange={(v) => void toggleAllowWorkerDone(t().id, v)}
                      />
                    </View>
                  </Card>

                  <If when={(taskDetail()?.children?.length ?? 0) > 0}>
                    <Card
                      title={`子任务 (${taskDetail()?.children?.length ?? 0})`}
                      subtitle="每轮子任务结果保存在各自笔记中；Router 汇总结果记录在本父任务笔记里"
                      right={
                        <View style={{ flexDirection: "row", gap: 6 }}>
                          <Badge
                            label={`运行 ${(taskDetail()?.children ?? []).filter((c) => c.status === "running").length}`}
                            tone="accent"
                          />
                          <Badge
                            label={`完成 ${(taskDetail()?.children ?? []).filter((c) => c.status === "done").length}`}
                            tone="up"
                          />
                          <Badge
                            label={`待验收 ${(taskDetail()?.children ?? []).filter((c) => c.status === "review").length}`}
                            tone="info"
                          />
                        </View>
                      }
                    >
                      <View style={{ gap: 6 }}>
                        <Each of={taskDetail()?.children ?? []}>
                          {(child) => (
                            <Press
                              testID={`subtask-row-${child().id}`}
                              onPress={() => void selectTask(child().id)}
                              style={{
                                padding: 10,
                                borderRadius: radius.inset,
                                borderWidth: 1,
                                borderColor: colors.line,
                                backgroundColor: colors.inset,
                                flexDirection: "row",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 8,
                              }}
                            >
                              <View style={{ flex: 1, gap: 2 }}>
                                <Text style={{ fontSize: 13, fontWeight: "500", color: colors.text, numberOfLines: 1 }}>
                                  {child().title}
                                </Text>
                                <Text style={{ fontSize: 11.5, color: colors.muted }}>
                                  {child().id}{child().role ? ` · ${child().role}` : ""}{child().updated ? ` · ${child().updated}` : ""}
                                </Text>
                              </View>
                              <Badge label={STATUS_LABEL[child().status] ?? child().status} tone={statusTone(child().status)} />
                            </Press>
                          )}
                        </Each>
                      </View>
                    </Card>
                  </If>

                  <If when={detailTab() === "exec"}>
                    <Card title="执行记录与实时流" subtitle="向运行中的 Worker 补充指示或检视最新输出">
                      <If when={workerLive()[t().id]}>
                        <Well padding={12} gap={6}>
                          <Badge label="Worker 实时输出" tone="accent" />
                          <Text style={{ fontSize: 13, color: colors.text, lineHeight: 19 }}>{workerLive()[t().id]}</Text>
                        </Well>
                      </If>

                      <If
                        when={taskTranscript().length > 0}
                        else={<Text style={{ fontSize: 13, color: colors.muted }}>暂无执行转录记录。</Text>}
                      >
                        <View style={{ gap: 10 }}>
                          <Each of={taskTranscript()}>
                            {(tr) => (
                              <Well padding={12} gap={4}>
                                <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                                  <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.muted }}>{tr().role}</Text>
                                  <Text style={{ fontSize: 11, color: colors.faint }}>{tr().at ?? ""}</Text>
                                </View>
                                <Markdown md={tr().text || "（空内容）"} compact />
                              </Well>
                            )}
                          </Each>
                        </View>
                      </If>

                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 4 }}>
                        <View style={{ flex: 1 }}>
                          <Field
                            testID="task-worker-msg-input"
                            value={workerNote()}
                            placeholder="向当前任务 Worker 发送追问或修正指令…"
                            onChange={(v) => workerNote.set(v)}
                            onSubmit={() => {
                              const msg = workerNote().trim();
                              if (!msg) return;
                              void sendWorkerMessage(t().id, msg).then(() => workerNote.set(""));
                            }}
                          />
                        </View>
                        <Button
                          label="发送指令"
                          icon="send"
                          variant="secondary"
                          disabled={!workerNote().trim()}
                          onPress={() => {
                            const msg = workerNote().trim();
                            if (!msg) return;
                            void sendWorkerMessage(t().id, msg).then(() => workerNote.set(""));
                          }}
                        />
                      </View>
                    </Card>
                  </If>

                  <If when={detailTab() === "note"}>
                    <Card title="Vault 任务笔记" subtitle="正文来自 Vault Markdown 文件，仅通过受守卫工具或人手工维护">
                      <Markdown md={taskDetail()?.body || "（任务笔记暂无正文）"} />
                    </Card>
                  </If>

                  <If when={detailTab() === "artifacts"}>
                    <Card
                      title="交付产物"
                      subtitle={
                        isTerminal
                          ? "仅允许内核校验后的安全文本预览，并可按指定路径原子导出到本机"
                          : "仅允许内核校验后的安全文本预览，并通过原生保存面板导出到本机"
                      }
                    >
                      <If
                        when={(taskDetail()?.artifacts.length ?? 0) > 0}
                        else={<Text style={{ fontSize: 13, color: colors.muted }}>该任务尚无交付产物。</Text>}
                      >
                        <View style={{ gap: 8 }}>
                          <Each of={taskDetail()?.artifacts ?? []}>
                            {(artPath) => (
                              <View
                                style={{
                                  flexDirection: "row",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  gap: 10,
                                  padding: 10,
                                  borderRadius: radius.inset,
                                  borderWidth: 1,
                                  borderColor: selectedArtifact() === artPath() ? colors.accent : colors.line,
                                  backgroundColor: colors.inset,
                                }}
                              >
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
                                  <Icon name="file" size={14} tint={colors.muted} />
                                  <Text style={{ fontSize: 13, color: colors.text, numberOfLines: 1 }}>{artPath()}</Text>
                                </View>
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                  <Button
                                    testID={`artifact-preview-${artPath()}`}
                                    label="预览"
                                    variant="secondary"
                                    size="small"
                                    onPress={() => void previewArtifact(t().id, artPath())}
                                  />
                                  <Button
                                    testID={`artifact-export-${artPath()}`}
                                    label="导出"
                                    icon="download"
                                    variant="primary"
                                    size="small"
                                    onPress={() => requestExportArtifact(t().id, artPath())}
                                  />
                                </View>
                              </View>
                            )}
                          </Each>
                        </View>
                      </If>

                      <If when={activePreview()}>
                        {(prev) => (
                          <Well padding={14} gap={8}>
                            <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                              <Text style={{ fontSize: 12, fontWeight: "600", color: colors.text }}>{prev().path}</Text>
                              <Text style={{ fontSize: 11, color: colors.faint }}>{prev().size} bytes</Text>
                            </View>
                            <If
                              when={prev().kind === "text"}
                              else={
                                <Text style={{ fontSize: 12.5, color: colors.warn }}>
                                  {prev().kind === "unsupported" ? (prev() as { reason: string }).reason : ""}
                                </Text>
                              }
                            >
                              <Markdown md={prev().kind === "text" ? (prev() as { text: string }).text : ""} compact />
                            </If>
                          </Well>
                        )}
                      </If>
                    </Card>
                  </If>
                </View>
              )}
            </If>
          </View>
        </Scroll>
      </View>

      <Dialog
        testID="new-task-dialog"
        open={newTaskModalOpen()}
        onClose={() => newTaskModalOpen.set(false)}
        title="新建任务"
        description="将在 Vault 中落盘新任务笔记，可选立即派工执行。"
        footer={
          <>
            <Button label="取消" variant="secondary" onPress={() => newTaskModalOpen.set(false)} />
            <Button testID="new-task-submit-btn" label="创建任务" variant="primary" busy={creating()} onPress={() => void submitCreate()} />
          </>
        }
      >
        <View style={{ gap: 12 }}>
          <View style={{ gap: 4 }}>
            <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>任务标题</Text>
            <Field testID="new-task-title-input" value={newTitle()} placeholder="例如：整理下周一版本发布清单" onChange={(v) => newTitle.set(v)} />
          </View>
          <View style={{ gap: 4 }}>
            <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>优先级</Text>
            <Select
              options={[
                { value: "P0", label: "P0 · 紧急" },
                { value: "P1", label: "P1 · 高" },
                { value: "P2", label: "P2 · 标准" },
                { value: "P3", label: "P3 · 低" },
              ]}
              value={newPriority()}
              onChange={(v) => newPriority.set(v)}
            />
          </View>
          <View style={{ gap: 4 }}>
            <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>执行角色（可选）</Text>
            <Select
              options={[{ value: "", label: "默认（由 Router 分配或 generalist）" }, ...roleOptions()]}
              value={newRole()}
              onChange={(v) => newRole.set(v)}
            />
          </View>
          <View style={{ gap: 4 }}>
            <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>附加说明 / 执行要求</Text>
            <Field
              value={newInstructions()}
              multiline
              numberOfLines={3}
              placeholder="可选：期望的交付物或参考上下文…"
              onChange={(v) => newInstructions.set(v)}
            />
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Text style={{ fontSize: 13, color: colors.text }}>创建后立即自动派工</Text>
            <Toggle testID="new-task-dispatch-toggle" value={newDispatchNow()} onChange={(v) => newDispatchNow.set(v)} label="创建后立即自动派工" />
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 13, color: colors.text }}>允许 Worker 直接完成（done）</Text>
              <Text style={{ fontSize: 11.5, color: colors.muted }}>关闭时需人工验收；开启后其子任务也自动继承</Text>
            </View>
            <Toggle testID="new-task-allow-done-toggle" value={newAllowWorkerDone()} onChange={(v) => newAllowWorkerDone.set(v)} label="允许 Worker 直接完成" />
          </View>
        </View>
      </Dialog>

      <Dialog
        open={dispatchOpen()}
        onClose={() => dispatchOpen.set(false)}
        title="派工执行"
        description="选择承担该任务的 Worker 角色并附带本次执行的额外说明。"
        footer={
          <>
            <Button label="取消" variant="secondary" onPress={() => dispatchOpen.set(false)} />
            <Button label="确认派工" variant="primary" busy={dispatching()} onPress={() => void submitDispatch()} />
          </>
        }
      >
        <View style={{ gap: 12 }}>
          <View style={{ gap: 4 }}>
            <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>执行角色</Text>
            <Select options={roleOptions()} value={dispatchRole()} onChange={(v) => dispatchRole.set(v)} />
          </View>
          <View style={{ gap: 4 }}>
            <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>本次额外指引（可选）</Text>
            <Field
              value={dispatchInstructions()}
              multiline
              numberOfLines={3}
              placeholder="如重点检查哪些文件或验收边界…"
              onChange={(v) => dispatchInstructions.set(v)}
            />
          </View>
        </View>
      </Dialog>

      <Dialog
        testID="artifact-export-dialog"
        open={exportTarget() !== null}
        onClose={() => exportTarget.set(null)}
        title="导出交付产物"
        description={exportTarget() ? `将 ${exportTarget()!.path} 原子写入指定本地路径（支持 ~/ 前缀）。` : undefined}
        footer={
          <>
            <Button label="取消" variant="secondary" onPress={() => exportTarget.set(null)} />
            <Button
              testID="artifact-export-confirm"
              label="确认导出"
              variant="primary"
              busy={exporting()}
              onPress={() => void confirmTerminalExport()}
            />
          </>
        }
      >
        <Field
          testID="artifact-export-path-input"
          value={exportPathInput()}
          placeholder="~/Downloads/artifact.txt"
          accessibilityLabel="导出目标路径"
          onChange={(v) => exportPathInput.set(v)}
          onSubmit={() => void confirmTerminalExport()}
        />
      </Dialog>
    </View>
  );
}
