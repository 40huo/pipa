import { Scroll, signal, Text, View } from "nsh";
import {
  answerDecision,
  focusedDecisionId,
  focusedDecisionRecord,
  loadDecisionDraft,
  openDecisionById,
  saveDecisionDraft,
  selectTask,
  snapshot,
} from "../client/store";
import type { Decision } from "../client/types";
import {
  Badge,
  Button,
  Card,
  CheckboxRow,
  ChoiceCard,
  colors,
  EmptyState,
  Field,
  Icon,
  Press,
  RadioGroup,
  radius,
  scrollbarTheme,
  tints,
  toast,
  Toggle,
  type Tone,
  Well,
} from "../ui";

const STATUS_BADGE: Record<Decision["status"], { label: string; tone: Tone }> = {
  pending: { label: "待回答", tone: "warn" },
  answered: { label: "已回答", tone: "up" },
  expired: { label: "已过期", tone: "danger" },
  cancelled: { label: "已取消", tone: "neutral" },
};

const KIND_LABEL: Record<Decision["kind"], string> = {
  triage: "候选筛选",
  question: "执行确认",
  feedback: "结果验收",
  other: "其他事项",
};

function formatAnswerSummary(answer: unknown): string {
  if (answer === undefined || answer === null) return "（无具体内容）";
  if (typeof answer === "string") return answer;
  try {
    return JSON.stringify(answer, null, 2);
  } catch {
    return String(answer);
  }
}

export function DecisionsScreen() {
  const selectedOption = signal<Record<string, string>>({});
  const selectedMulti = signal<Record<string, string[]>>({});
  const dropRestById = signal<Record<string, boolean>>({});
  const draftText = signal<Record<string, string>>({});
  const submitting = signal<string | null>(null);

  const allDecisions = (): Decision[] => {
    const base = snapshot()?.decisions ?? [];
    const focused = focusedDecisionRecord();
    if (focused && !base.some((d) => d.id === focused.id)) {
      return [focused, ...base];
    }
    return base.map((d) => (focused && d.id === focused.id ? focused : d));
  };

  const activeDecision = (): Decision | null => {
    const list = allDecisions();
    const fid = focusedDecisionId();
    if (fid) {
      const match = list.find((d) => d.id === fid);
      if (match) return match;
    }
    return list.find((d) => d.status === "pending") ?? list[0] ?? null;
  };

  const chooseDec = (dec: Decision) => {
    void openDecisionById(dec.id);
    if (draftText()[dec.id] === undefined) {
      void loadDecisionDraft(dec.id).then((saved) => {
        if (saved) draftText.set({ ...draftText(), [dec.id]: saved });
      });
    }
  };

  const toggleMultiOption = (decId: string, value: string, checked: boolean) => {
    const cur = selectedMulti()[decId] ?? [];
    const next = checked ? (cur.includes(value) ? cur : [...cur, value]) : cur.filter((v) => v !== value);
    selectedMulti.set({ ...selectedMulti(), [decId]: next });
  };

  const submitAnswer = async (dec: Decision) => {
    let payload: unknown;
    if (dec.kind === "triage") {
      const picks = selectedMulti()[dec.id] ?? [];
      const dropRest = dropRestById()[dec.id] ?? false;
      payload = { selected: picks, dropRest };
    } else if (dec.multi) {
      const picks = selectedMulti()[dec.id] ?? [];
      const note = (draftText()[dec.id] ?? "").trim();
      if (picks.length === 0 && !note) {
        void toast({ kind: "warning", title: "请至少选择一项或填写回复内容" });
        return;
      }
      payload = note ? { selected: picks, note } : picks;
    } else {
      const opt = selectedOption()[dec.id];
      const text = (draftText()[dec.id] ?? "").trim();
      if (!opt && !text) {
        void toast({ kind: "warning", title: "请选择一个选项或输入补充回答" });
        return;
      }
      payload = text ? (opt ? `${opt}（${text}）` : text) : opt;
    }

    submitting.set(dec.id);
    try {
      const res = await answerDecision(dec.id, payload);
      if (res.ok) {
        saveDecisionDraft(dec.id, "");
        void toast({ kind: "success", title: "决定已提交", description: dec.id });
      }
    } catch (err) {
      void toast({
        kind: "error",
        title: "提交失败",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      submitting.set(null);
    }
  };

  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: colors.background }}>
      <View
        style={{
          width: 310,
          borderRightWidth: 1,
          borderRightColor: colors.line,
          backgroundColor: colors.inset,
        }}
      >
        <View style={{ paddingHorizontal: 14, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: colors.line }}>
          <Text style={{ fontSize: 12, fontWeight: "600", color: colors.muted }}>
            全部待决与历史记录 ({allDecisions().length})
          </Text>
        </View>
        <Scroll style={{ flex: 1 }} scrollbar={scrollbarTheme}>
          <View style={{ padding: 10, gap: 6 }}>
            <If
              when={allDecisions().length > 0}
              else={
                <EmptyState
                  icon="inbox"
                  title="暂无待决记录"
                  description="Worker 发起提问、需要验收或晨间筛选时会出现在这里。"
                />
              }
            >
              <Each of={allDecisions()}>
                {(item) => {
                  const isSelected = () => activeDecision()?.id === item().id;
                  const meta = () => STATUS_BADGE[item().status];
                  return (
                    <Press
                      testID={`decision-list-${item().id}`}
                      onPress={() => chooseDec(item())}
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
                        <Badge label={KIND_LABEL[item().kind]} tone="neutral" />
                        <Badge label={meta().label} tone={meta().tone} />
                      </View>
                      <Text style={{ fontSize: 13, fontWeight: "500", color: colors.text, numberOfLines: 2 }}>
                        {item().question}
                      </Text>
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                        <Text style={{ fontSize: 11, color: colors.faint, fontVariant: ["tabular-nums"] }}>
                          {item().id}
                        </Text>
                        <If when={item().taskId}>
                          <Text style={{ fontSize: 11, color: colors.muted }}>{item().taskId}</Text>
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
        <View style={{ padding: 24, gap: 16 }}>
          <If
            when={activeDecision()}
            else={
              <EmptyState
                icon="check"
                title="所有待决均已清空"
                description="目前没有需要你确认的问题，你可以继续在任务工作台查看执行进度。"
              />
            }
          >
            {(dec) => (
              <View style={{ gap: 16 }}>
                <Card
                  title={KIND_LABEL[dec().kind]}
                  subtitle={`ID: ${dec().id} · 创建于 ${dec().createdAt}`}
                  right={<Badge label={STATUS_BADGE[dec().status].label} tone={STATUS_BADGE[dec().status].tone} />}
                >
                  <Text style={{ fontSize: 15, fontWeight: "600", color: colors.text, lineHeight: 22 }}>
                    {dec().question}
                  </Text>

                  <If when={dec().taskId}>
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingTop: 4 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Icon name="tasks" size={14} tint={colors.muted} />
                        <Text style={{ fontSize: 12.5, color: colors.muted }}>关联任务：{dec().taskId}</Text>
                      </View>
                      <Button
                        testID="decision-open-task-btn"
                        label="查看关联任务"
                        icon="external"
                        variant="secondary"
                        size="small"
                        onPress={() => void selectTask(dec().taskId!)}
                      />
                    </View>
                  </If>
                </Card>

                <If
                  when={dec().status === "pending"}
                  else={
                    <Card
                      title="最终结果"
                      right={<Badge label={STATUS_BADGE[dec().status].label} tone={STATUS_BADGE[dec().status].tone} />}
                    >
                      <Well padding={12} gap={6}>
                        <Text style={{ fontSize: 12, color: colors.muted }}>
                          {dec().status === "answered"
                            ? `已于 ${dec().answeredAt ?? "刚才"} 提交决定`
                            : dec().status === "expired"
                              ? "该待决在截止前未收到回答，已自动过期"
                              : "该待决已取消"}
                        </Text>
                        <Text style={{ fontSize: 13, color: colors.text, fontFamily: "monospace" }}>
                          {formatAnswerSummary(dec().answer)}
                        </Text>
                      </Well>
                    </Card>
                  }
                >
                  <Card title="做出决定" subtitle="多客户端并发回答同一事项时，后台仅保留首次裁决结果">
                    <If when={dec().kind === "triage"}>
                      <View style={{ gap: 6 }}>
                        <Each of={dec().options ?? []}>
                          {(opt, idx) => (
                            <CheckboxRow
                              testID={`triage-opt-${idx()}`}
                              first={idx() === 0}
                              label={opt()}
                              checked={(selectedMulti()[dec().id] ?? []).includes(opt())}
                              onChange={(checked) => toggleMultiOption(dec().id, opt(), checked)}
                            />
                          )}
                        </Each>
                        <View
                          style={{
                            marginTop: 6,
                            paddingTop: 10,
                            borderTopWidth: 1,
                            borderTopColor: colors.line,
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                          }}
                        >
                          <View style={{ gap: 2 }}>
                            <Text style={{ fontSize: 13, fontWeight: "500", color: colors.text }}>
                              放弃未勾选项（dropRest）
                            </Text>
                            <Text style={{ fontSize: 12, color: colors.muted }}>
                              勾选后未选中的候选任务将自动标记为已放弃
                            </Text>
                          </View>
                          <Toggle
                            testID="triage-drop-rest-toggle"
                            value={dropRestById()[dec().id] ?? false}
                            label="放弃未勾选项"
                            onChange={(v) => dropRestById.set({ ...dropRestById(), [dec().id]: v })}
                          />
                        </View>
                      </View>
                    </If>

                    <If when={dec().kind !== "triage" && dec().multi === true && (dec().options?.length ?? 0) > 0}>
                      <View style={{ gap: 4 }}>
                        <Each of={dec().options ?? []}>
                          {(opt, idx) => (
                            <CheckboxRow
                              testID={`decision-multi-${idx()}`}
                              first={idx() === 0}
                              label={opt()}
                              checked={(selectedMulti()[dec().id] ?? []).includes(opt())}
                              onChange={(checked) => toggleMultiOption(dec().id, opt(), checked)}
                            />
                          )}
                        </Each>
                      </View>
                    </If>

                    <If when={dec().kind !== "triage" && !dec().multi && (dec().options?.length ?? 0) > 0}>
                      <RadioGroup style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
                        <Each of={dec().options ?? []}>
                          {(opt, idx) => (
                            <ChoiceCard
                              testID={`decision-opt-${idx()}`}
                              title={opt()}
                              selected={(selectedOption()[dec().id] ?? "") === opt()}
                              onSelect={() => selectedOption.set({ ...selectedOption(), [dec().id]: opt() })}
                            />
                          )}
                        </Each>
                      </RadioGroup>
                    </If>

                    <If when={dec().kind !== "triage"}>
                      <View style={{ gap: 6 }}>
                        <Text style={{ fontSize: 12, fontWeight: "500", color: colors.muted }}>补充说明 / 自定义回答</Text>
                        <Field
                          testID="decision-freeform-input"
                          value={draftText()[dec().id] ?? ""}
                          multiline
                          numberOfLines={3}
                          placeholder="可直接输入具体决策或对所选选项补充备注…"
                          onChange={(v) => {
                            draftText.set({ ...draftText(), [dec().id]: v });
                            saveDecisionDraft(dec().id, v);
                          }}
                        />
                      </View>
                    </If>

                    <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                      <Button
                        testID="decision-submit-btn"
                        label="提交决定"
                        icon="check"
                        variant="primary"
                        busy={submitting() === dec().id}
                        onPress={() => void submitAnswer(dec())}
                      />
                    </View>
                  </Card>
                </If>
              </View>
            )}
          </If>
        </View>
      </Scroll>
    </View>
  );
}
