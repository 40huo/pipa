import { Scroll, signal, Text, View } from "nsh";
import {
  activeSection,
  newScheduleModalOpen,
  previewSchedule,
  removeSchedule,
  runScheduleNow,
  saveSchedule,
  selectTask,
  snapshot,
  toggleSchedule,
} from "../client/store";
import { WriteOutcomeUnknown } from "../client/transport";
import type { ScheduleDelivery, ScheduleDraftInput, ScheduleInfo, SchedulePreview } from "../client/types";
import {
  Badge,
  Button,
  Card,
  ChoiceCard,
  colors,
  confirmAlert,
  Dialog,
  EmptyState,
  Field,
  RadioGroup,
  Row,
  scrollbarTheme,
  Segmented,
  tints,
  toast,
  Toggle,
  type Tone,
  Well,
} from "../ui";

type EditableKind = "at" | "every" | "cron";

const KIND_OPTIONS: { value: EditableKind; label: string }[] = [
  { value: "at", label: "一次性 (at)" },
  { value: "every", label: "固定间隔 (every)" },
  { value: "cron", label: "周期规则 (cron)" },
];

function kindBadge(item: ScheduleInfo): { label: string; tone: Tone } {
  const k = item.kind ?? (item.def.at ? "at" : item.def.every ? "every" : item.def.idle ? "idle" : "cron");
  switch (k) {
    case "at":
      return { label: "一次性", tone: "info" };
    case "every":
      return { label: "固定间隔", tone: "accent" };
    case "idle":
      return { label: "闲时", tone: "neutral" };
    default:
      return { label: "Cron", tone: "neutral" };
  }
}

function deliveryBadge(status: ScheduleDelivery["status"]): { label: string; tone: Tone } {
  switch (status) {
    case "delivered":
      return { label: "已投递", tone: "up" };
    case "planned":
      return { label: "已计划", tone: "info" };
    case "missed":
      return { label: "已错过", tone: "danger" };
    case "cancelled":
      return { label: "已取消", tone: "neutral" };
  }
}

export function SchedulesScreen() {
  const editingId = signal<string | null>(null);
  const label = signal("");
  const kind = signal<EditableKind>("at");
  const atValue = signal("");
  const everyValue = signal("30m");
  const cronValue = signal("0 9 * * 1-5");
  const startAtValue = signal("");
  const endAtValue = signal("");
  const taskIdValue = signal("");
  const catchUpValue = signal("2h");
  const wakeValue = signal("");
  const preview = signal<SchedulePreview | null>(null);
  const saving = signal(false);
  const triggering = signal<string[]>([]);

  const trigger = async (id: string) => {
    if (triggering().includes(id)) return;
    triggering.set([...triggering(), id]);
    try {
      await runScheduleNow(id);
    } catch (err) {
      const unknown = err instanceof WriteOutcomeUnknown;
      void toast({
        kind: unknown ? "warning" : "error",
        title: unknown ? "日程触发结果待确认" : "触发日程失败",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      triggering.set(triggering().filter((item) => item !== id));
    }
  };

  const schedules = () => snapshot()?.schedules ?? [];

  const runPreview = async (draft: ScheduleDraftInput) => {
    try {
      const res = await previewSchedule(draft);
      preview.set(res);
      if (draft.kind === "at" && res.valid && res.resolvedAt && !atValue().trim()) {
        atValue.set(res.resolvedAt);
      }
      if (draft.afterMinutes && res.resolvedAt) {
        atValue.set(res.resolvedAt);
      }
    } catch (err) {
      preview.set({
        valid: false,
        error: err instanceof Error ? err.message : String(err),
        kind: draft.kind,
        timezone: snapshot()?.timezone ?? "Asia/Shanghai",
        occurrences: [],
      });
    }
  };

  const openCreate = () => {
    editingId.set(null);
    label.set("");
    kind.set("at");
    atValue.set("");
    everyValue.set("30m");
    cronValue.set("0 9 * * 1-5");
    startAtValue.set("");
    endAtValue.set("");
    taskIdValue.set("");
    catchUpValue.set("2h");
    wakeValue.set("");
    preview.set(null);
    newScheduleModalOpen.set(true);
  };

  const openEdit = (item: ScheduleInfo) => {
    const k: EditableKind = item.def.at ? "at" : item.def.every ? "every" : "cron";
    editingId.set(item.def.id);
    label.set(item.def.label ?? "");
    kind.set(k);
    atValue.set(item.def.at ?? "");
    everyValue.set(item.def.every ?? "30m");
    cronValue.set(item.def.cron ?? "0 9 * * 1-5");
    startAtValue.set(item.def.startAt ?? "");
    endAtValue.set(item.def.endAt ?? "");
    taskIdValue.set(item.def.taskId ?? "");
    catchUpValue.set(item.def.catchUp ?? "2h");
    wakeValue.set(item.def.wake ?? "");
    newScheduleModalOpen.set(true);
    void runPreview({
      id: item.def.id,
      label: item.def.label,
      kind: k,
      at: item.def.at,
      every: item.def.every,
      cron: item.def.cron,
      startAt: item.def.startAt,
      endAt: item.def.endAt,
      taskId: item.def.taskId,
      catchUp: item.def.catchUp,
      wake: item.def.wake,
    });
  };

  const applyPresetIn30Min = () => {
    kind.set("at");
    if (!label().trim()) label.set("30 分钟后提醒");
    if (!wakeValue().trim()) wakeValue.set("请检查刚才预约跟进的事项");
    void runPreview({ kind: "at", afterMinutes: 30, label: label(), catchUp: catchUpValue() });
  };

  const applyPresetWeekday = () => {
    kind.set("cron");
    cronValue.set("0 9 * * 1-5");
    if (!label().trim()) label.set("工作日晨间检查");
    if (!wakeValue().trim()) wakeValue.set("请检查今天待验收的任务");
    void runPreview({ kind: "cron", cron: "0 9 * * 1-5", label: label(), catchUp: catchUpValue() });
  };

  const buildCurrentDraft = (): ScheduleDraftInput => ({
    id: editingId() ?? undefined,
    label: label().trim() || undefined,
    kind: kind(),
    ...(kind() === "at"
      ? { at: atValue().trim() }
      : kind() === "every"
        ? { every: everyValue().trim() }
        : { cron: cronValue().trim() }),
    startAt: startAtValue().trim() || undefined,
    endAt: endAtValue().trim() || undefined,
    taskId: taskIdValue().trim() || undefined,
    catchUp: catchUpValue().trim() || undefined,
    wake: wakeValue().trim() || undefined,
  });

  const submitSave = async () => {
    const k = kind();
    if (k === "at" && !atValue().trim()) {
      void toast({ kind: "warning", title: "请填写触发时间或先点按「30 分钟后」" });
      return;
    }
    if (k === "every" && !everyValue().trim()) {
      void toast({ kind: "warning", title: "请填写间隔时长（如 30m）" });
      return;
    }
    if (k === "cron" && !cronValue().trim()) {
      void toast({ kind: "warning", title: "请填写五段 Cron 表达式" });
      return;
    }
    saving.set(true);
    try {
      const id = editingId() ?? `${k}-${Date.now().toString(36)}`;
      await saveSchedule({
        id,
        label: label().trim() || undefined,
        kind: k,
        ...(k === "at"
          ? { at: atValue().trim() }
          : k === "every"
            ? { every: everyValue().trim() }
            : { cron: cronValue().trim() }),
        startAt: startAtValue().trim() || undefined,
        endAt: endAtValue().trim() || undefined,
        taskId: taskIdValue().trim() || undefined,
        catchUp: catchUpValue().trim() || undefined,
        wake: wakeValue().trim() || undefined,
      });
      newScheduleModalOpen.set(false);
      void toast({ kind: "success", title: editingId() ? "日程已更新" : "日程已创建", description: label().trim() || id });
    } catch (err) {
      void toast({ kind: "error", title: "保存日程失败", description: err instanceof Error ? err.message : String(err) });
    } finally {
      saving.set(false);
    }
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <View
        style={{
          paddingHorizontal: 18,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderBottomColor: colors.line,
          backgroundColor: colors.inset,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <Text style={{ fontSize: 12.5, color: colors.muted }}>
          Vault 时区：{snapshot()?.timezone ?? "Asia/Shanghai"} · 关闭窗口后仍由后台服务按计划触发
        </Text>
        <Button testID="schedules-new-btn" label="新建日程" icon="plus" variant="primary" onPress={openCreate} />
      </View>

      <Scroll style={{ flex: 1 }} scrollbar={scrollbarTheme}>
        <View style={{ padding: 20, gap: 12 }}>
          <If
            when={schedules().length > 0}
            else={
              <EmptyState
                icon="clock"
                title="暂无定时日程"
                description="支持一次性预约（提交时固化本地时刻）、固定间隔以及工作日 Cron 规则。"
                action={<Button label="创建第一条日程" icon="plus" variant="primary" onPress={openCreate} />}
              />
            }
          >
            <Each of={schedules()}>
              {(item) => {
                const kb = () => kindBadge(item());
                const latestDelivery = () => item().deliveries?.[0];
                const expr = () =>
                  item().def.at ?? item().def.every ?? item().def.cron ?? item().def.idle?.windows.join(", ") ?? "-";
                return (
                  <Card
                    title={item().def.label ?? item().def.id}
                    subtitle={`ID: ${item().def.id} · 表达式: ${expr()}${item().def.catchUp ? ` · 宽限 ${item().def.catchUp}` : ""}`}
                    right={
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <Badge label={kb().label} tone={kb().tone} />
                        <If when={item().disabled}>
                          <Badge label="已停用" tone="neutral" />
                        </If>
                        <If when={!!item().expired}>
                          <Badge label="已结束" tone="neutral" />
                        </If>
                        <If when={!!item().cancelledAt}>
                          <Badge label="已取消" tone="neutral" />
                        </If>
                        <If when={!!item().missedAt}>
                          <Badge label="已错过宽限" tone="danger" />
                        </If>
                        <Toggle
                          testID={`schedule-toggle-${item().def.id}`}
                          value={!item().disabled}
                          label={`启用日程 ${item().def.id}`}
                          onChange={(enabled) => void toggleSchedule(item().def.id, !enabled)}
                        />
                      </View>
                    }
                  >
                    <Row first>
                      <View style={{ flex: 1, gap: 4 }}>
                        <Text style={{ fontSize: 13, color: colors.text }}>
                          {item().def.wake || (item().def.reconcile ? "检查待做积压并对账" : "例行触发")}
                        </Text>
                        <If when={!!item().def.startAt || !!item().def.endAt || !!item().def.taskId}>
                          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                            <If when={!!item().def.startAt || !!item().def.endAt}>
                              <Text style={{ fontSize: 11.5, color: colors.muted, fontVariant: ["tabular-nums"] }}>
                                生效范围：{item().def.startAt ?? "立即"} → {item().def.endAt ?? "不限"}
                              </Text>
                            </If>
                            <If when={!!item().def.taskId}>
                              <Button
                                label={`关联任务 ${item().def.taskId}`}
                                size="small"
                                variant="secondary"
                                onPress={() => {
                                  const tid = item().def.taskId;
                                  if (!tid) return;
                                  activeSection.set("tasks");
                                  void selectTask(tid);
                                }}
                              />
                            </If>
                          </View>
                        </If>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
                          <If when={!!item().nextRun}>
                            <Text style={{ fontSize: 12, color: colors.accent, fontVariant: ["tabular-nums"] }}>
                              下次触发：{item().nextRun}
                            </Text>
                          </If>
                          <If when={!!item().lastRun}>
                            <Text style={{ fontSize: 12, color: colors.muted, fontVariant: ["tabular-nums"] }}>
                              上次执行：{item().lastRun}
                            </Text>
                          </If>
                          <If when={latestDelivery()}>
                            {(d) => (
                              <Badge
                                label={`投递: ${deliveryBadge(d().status).label} (${d().scheduledAt})`}
                                tone={deliveryBadge(d().status).tone}
                              />
                            )}
                          </If>
                        </View>
                      </View>

                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Button
                          testID={`schedule-run-${item().def.id}`}
                          label="立即运行"
                          icon="play"
                          variant="secondary"
                          size="small"
                          busy={triggering().includes(item().def.id)}
                          onPress={() => void trigger(item().def.id)}
                        />
                        <Button
                          testID={`schedule-edit-${item().def.id}`}
                          label="编辑"
                          icon="edit"
                          variant="secondary"
                          size="small"
                          onPress={() => openEdit(item())}
                        />
                        <Button
                          testID={`schedule-remove-${item().def.id}`}
                          label={item().def.at ? "取消日程" : "删除"}
                          icon="trash"
                          variant="danger"
                          size="small"
                          onPress={() => {
                            void confirmAlert({
                              title: `移除日程「${item().def.label ?? item().def.id}」？`,
                              description: "将从 90-Meta/schedules.yaml 移除并记录取消状态。",
                              actions: [
                                { id: "cancel", label: "保留", role: "cancel" },
                                { id: "confirm", label: "确认移除", role: "destructive" },
                              ],
                            }).then((res) => {
                              if (res.action === "confirm") void removeSchedule(item().def.id);
                            });
                          }}
                        />
                      </View>
                    </Row>
                  </Card>
                );
              }}
            </Each>
          </If>
        </View>
      </Scroll>

      <Dialog
        testID="schedule-editor-dialog"
        open={newScheduleModalOpen()}
        onClose={() => newScheduleModalOpen.set(false)}
        title={editingId() ? "编辑日程" : "新建日程"}
        description="固定时刻按 Vault 时区计算；「30 分钟后」在点按或提交时固化，不会在重启后重新倒数。"
        width={540}
        footer={
          <>
            <Button label="取消" variant="secondary" onPress={() => newScheduleModalOpen.set(false)} />
            <Button
              label="刷新预览"
              variant="secondary"
              onPress={() => void runPreview(buildCurrentDraft())}
            />
            <Button
              testID="schedule-save-btn"
              label="保存日程"
              icon="check"
              variant="primary"
              busy={saving()}
              onPress={() => void submitSave()}
            />
          </>
        }
      >
        <View style={{ gap: 12 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Segmented
              options={KIND_OPTIONS}
              value={kind()}
              size="small"
              onChange={(nextKind) => {
                kind.set(nextKind);
                void runPreview(buildCurrentDraft());
              }}
            />
            <View style={{ flexDirection: "row", gap: 6 }}>
              <Button
                testID="schedule-preset-30m"
                label="30 分钟后"
                size="small"
                variant="secondary"
                onPress={applyPresetIn30Min}
              />
              <Button
                testID="schedule-preset-weekday"
                label="工作日 09:00"
                size="small"
                variant="secondary"
                onPress={applyPresetWeekday}
              />
            </View>
          </View>

          <View style={{ gap: 4 }}>
            <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>名称标签</Text>
            <Field testID="schedule-label-input" value={label()} placeholder="例如：每周工作台回顾" onChange={(v) => label.set(v)} />
          </View>

          <If when={kind() === "at"}>
            <View style={{ gap: 4 }}>
              <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>
                触发时刻（本地墙钟 YYYY-MM-DDTHH:mm:ss）
              </Text>
              <Field
                testID="schedule-at-input"
                value={atValue()}
                placeholder="2026-12-06T09:00:00"
                onChange={(v) => {
                  atValue.set(v);
                  void runPreview({ kind: "at", at: v, catchUp: catchUpValue() });
                }}
              />
            </View>
          </If>

          <If when={kind() === "every"}>
            <View style={{ gap: 4 }}>
              <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>间隔时长（如 30m / 2h）</Text>
              <Field
                testID="schedule-every-input"
                value={everyValue()}
                placeholder="30m"
                onChange={(v) => {
                  everyValue.set(v);
                  void runPreview({ kind: "every", every: v, catchUp: catchUpValue() });
                }}
              />
            </View>
          </If>

          <If when={kind() === "cron"}>
            <View style={{ gap: 4 }}>
              <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>五段 Cron 表达式</Text>
              <Field
                testID="schedule-cron-input"
                value={cronValue()}
                placeholder="0 9 * * 1-5"
                onChange={(v) => {
                  cronValue.set(v);
                  void runPreview({ kind: "cron", cron: v, catchUp: catchUpValue() });
                }}
              />
            </View>
          </If>

          <View style={{ flexDirection: "row", gap: 10 }}>
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>开始时间（可选 startAt）</Text>
              <Field
                testID="schedule-start-input"
                value={startAtValue()}
                placeholder="2026-12-07T03:00:00"
                onChange={(v) => startAtValue.set(v)}
              />
            </View>
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>截止时间（可选 endAt）</Text>
              <Field
                testID="schedule-end-input"
                value={endAtValue()}
                placeholder="2026-12-07T10:00:00"
                onChange={(v) => endAtValue.set(v)}
              />
            </View>
          </View>

          <View style={{ flexDirection: "row", gap: 10 }}>
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>关联父任务 ID（可选）</Text>
              <Field value={taskIdValue()} placeholder="例如 T-20261206-01" onChange={(v) => taskIdValue.set(v)} />
            </View>
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>休眠恢复宽限（catchUp）</Text>
              <Field value={catchUpValue()} placeholder="2h" onChange={(v) => catchUpValue.set(v)} />
            </View>
          </View>

          <View style={{ gap: 4 }}>
            <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>到点唤醒指令（wake）</Text>
            <Field
              testID="schedule-wake-input"
              value={wakeValue()}
              multiline
              numberOfLines={2}
              placeholder="请检查今天待验收的任务"
              onChange={(v) => wakeValue.set(v)}
            />
          </View>

          <If when={preview()}>
            {(p) => (
              <Well padding={12} gap={8} style={p().valid ? undefined : { backgroundColor: tints.danger, borderColor: colors.danger }}>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                  <Text style={{ fontSize: 12, fontWeight: "600", color: p().valid ? colors.text : colors.danger }}>
                    触发预览 ({p().timezone})
                  </Text>
                  <Badge label={p().valid ? "有效" : "待修正"} tone={p().valid ? "up" : "danger"} />
                </View>
                <If when={p().error}>
                  <Text style={{ fontSize: 12, color: colors.danger }}>{p().error}</Text>
                </If>
                <If when={p().dstWarning}>
                  <Text style={{ fontSize: 12, color: colors.warn }}>{p().dstWarning}</Text>
                </If>
                <If when={(p().dstCandidates?.length ?? 0) > 0}>
                  <RadioGroup style={{ flexDirection: "row", gap: 8 }}>
                    <Each of={p().dstCandidates ?? []}>
                      {(cand) => (
                        <ChoiceCard
                          title={cand().offsetLabel}
                          detail={cand().display}
                          selected={atValue() === cand().at}
                          onSelect={() => {
                            atValue.set(cand().at);
                            void runPreview({ kind: "at", at: cand().at });
                          }}
                        />
                      )}
                    </Each>
                  </RadioGroup>
                </If>
                <Each of={p().occurrences}>
                  {(slot) => (
                    <Text style={{ fontSize: 12.5, color: colors.accent, fontVariant: ["tabular-nums"] }}>
                      {slot().display}
                    </Text>
                  )}
                </Each>
              </Well>
            )}
          </If>
        </View>
      </Dialog>
    </View>
  );
}
