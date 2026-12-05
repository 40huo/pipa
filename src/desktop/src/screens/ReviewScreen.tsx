import { batch, cleanup, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { connStatus, daemonStatus, getTransport } from "../client/store";
import type { AuditEvent, MetaTarget, ReviewInfo, ProposalResolveInput } from "../client/types";
import { Badge, Button, Card, colors, Field, scrollbarTheme, Segmented } from "../ui";

type Tab = "rules" | "proposals" | "audit";
const tabs = [{ value: "rules", label: "规则与记忆" }, { value: "proposals", label: "待审提案" }, { value: "audit", label: "审计日志" }] as const;
const targets = [{ value: "runbook", label: "Runbook" }, { value: "memory", label: "Memory" }] as const;

export function ReviewScreen() {
  const tab = signal<Tab>("rules");
  const target = signal<MetaTarget>("runbook");
  const info = signal<ReviewInfo | null>(null);
  const loadedVault = signal<string | undefined>(undefined);
  const needsReload = signal(false);
  const events = signal<AuditEvent[]>([]);
  const draft = signal("");
  const selected = signal("");
  const editing = signal(false);
  const busy = signal(false);
  const error = signal("");
  const notice = signal("");
  const search = signal("");
  let generation = 0;
  let previousVault: string | undefined;
  let wasConnected = false;
  let previousTransport: ReturnType<typeof getTransport> | undefined;
  const vaultId = () => daemonStatus()?.vaultId;
  const online = () => connStatus() === "connected" && !!vaultId();
  const proposal = () => info()?.proposals.find(p => p.name === selected());
  const resetDraft = () => batch(() => {
    editing.set(false);
    draft.set(info()?.[target()] ?? "");
  });
  async function load(discard = false) {
    const id = vaultId();
    if (!id || !online() || busy()) return;
    if (editing() && !discard) return;
    const g = ++generation;
    const t = getTransport();
    busy.set(true); error.set(""); notice.set("");
    try {
      if (tab() === "audit") {
        const rows = await t.auditTail(id, 200);
        if (g === generation && vaultId() === id) events.set(rows.slice().reverse());
      } else {
        const data = await t.reviewGet(id);
        if (g === generation && vaultId() === id) {
          batch(() => {
            info.set(data);
            loadedVault.set(id);
            needsReload.set(false);
            if (!data.proposals.some(p => p.name === selected())) {
              selected.set(data.proposals[0]?.name ?? "");
              if (tab() === "proposals") target.set(data.proposals[0]?.target ?? "runbook");
            }
            resetDraft();
          });
        }
      }
    } catch (e) { if (g === generation) error.set(String((e as Error).message ?? e)); }
    finally { if (g === generation) busy.set(false); }
  }
  // Vault 更换时清空旧编辑上下文；同 Vault 断线只禁用提交，保留草稿。
  effect(() => {
    const id = vaultId();
    const connected = online();
    const transport = getTransport();
    untracked(() => {
      const changed = id !== previousVault || transport !== previousTransport;
      const reconnected = connected && !wasConnected;
      wasConnected = connected;
      if (changed) {
        previousVault = id;
        previousTransport = transport;
        generation++;
        busy.set(false); info.set(null); loadedVault.set(undefined); needsReload.set(false); events.set([]); selected.set(""); draft.set(""); editing.set(false); error.set(""); notice.set("");
      }
      if (connected && (changed || reconnected) && !editing()) void load();
    });
  });
  cleanup(() => { generation++; });
  const changeTab = (value: Tab) => {
    if (editing() || busy()) return;
    tab.set(value);
    if (value === "proposals") { target.set(proposal()?.target ?? "runbook"); resetDraft(); }
    void load();
  };
  async function commit(action: "save" | "apply" | "dismiss") {
    const id = vaultId(); const data = info(); const p = proposal();
    if (!id || !data || loadedVault() !== id || !online() || busy() || needsReload()) return;
    if (action !== "save" && !p) return;
    const g = ++generation;
    const t = getTransport();
    const document = { target: target(), content: draft(), revision: data.revisions[target()] };
    busy.set(true); error.set(""); notice.set("");
    try {
      if (action === "save") await t.reviewSave(id, document);
      else {
        const base = { name: p!.name, revision: data.proposalRevisions[p!.name] };
        const input: ProposalResolveInput = action === "apply" ? { ...base, action, document } : { ...base, action };
        await t.reviewResolve(id, input);
      }
      if (generation !== g || vaultId() !== id) return;
      editing.set(false); busy.set(false);
      needsReload.set(true);
      const refreshGeneration = generation + 1;
      await load(true);
      if (generation === refreshGeneration && vaultId() === id && !error()) notice.set(action === "save" ? "文档已保存" : "提案已归档");
    } catch (e) {
      if (generation === g) {
        needsReload.set(true);
        error.set(`${String((e as Error).message ?? e)}。请核对最新文档与提案状态后再提交。`);
      }
    }
    finally { if (generation === g) busy.set(false); }
  }
  const visibleEvents = () => events().filter(e => JSON.stringify(e).toLowerCase().includes(search().toLowerCase()));
  return (
    <Scroll style={{ flex: 1, backgroundColor: colors.background }} scrollbar={scrollbarTheme}>
      <View style={{ padding: 24, gap: 16, maxWidth: 1000 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Segmented testID="review-tab" options={tabs} value={tab()} onChange={changeTab} />
          <Button testID="review-refresh" label="刷新" icon="refresh" variant="secondary" disabled={!online() || editing()} busy={busy()} onPress={() => void load()} />
        </View>
        <If when={!online()}><Text style={{ color: colors.muted }}>后台未连接，当前内容仅供参考。</Text></If>
        <If when={error()}><Text testID="review-error" style={{ color: colors.muted }}>{error()}</Text></If>
        <If when={notice()}><Text style={{ color: colors.text }}>{notice()}</Text></If>
        <If when={tab() === "audit"}>
          <Card title="最近审计记录" subtitle="最近 200 条 · 只读 · 按时间倒序">
            <Field testID="audit-search" value={search()} onChange={search.set} placeholder="搜索事件、任务或执行者" />
            <If when={visibleEvents().length === 0}><Text style={{ color: colors.muted }}>暂无匹配记录</Text></If>
            <Each of={visibleEvents()}>{row => (
              <View style={{ gap: 5, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: colors.line }}>
                <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}><Badge label={row().actor} tone="neutral" /><Text style={{ color: colors.text, fontWeight: "600" }}>{row().action}</Text><Text style={{ color: colors.muted }}>{row().t}</Text></View>
                <Text style={{ color: colors.muted, fontSize: 12 }}>{JSON.stringify(Object.fromEntries(Object.entries(row()).filter(([key]) => !["actor", "action", "t"].includes(key))), null, 2)}</Text>
              </View>
            )}</Each>
          </Card>
        </If>
        <If when={tab() !== "audit" && info() !== null}>
          <If when={tab() === "proposals"}>
            <Card title="待审提案" subtitle="仅显示原文；应用时由你编辑最终文档，不自动合并。">
              <If when={!info()?.proposals.length}><Text style={{ color: colors.muted }}>暂无待审提案</Text></If>
              <Each of={info()?.proposals ?? []}>{item => <Button label={item().title} testID={`proposal-${item().name}`} variant="secondary" selected={selected() === item().name} disabled={editing() || busy()} onPress={() => { selected.set(item().name); target.set(item().target ?? "runbook"); resetDraft(); }} />}</Each>
              <If when={proposal()}>
                <Field value={proposal()?.content ?? ""} readonly multiline numberOfLines={5} onChange={() => {}} />
                <Text style={{ color: colors.muted }}>{proposal()?.updatedAt}</Text>
                <Button testID="proposal-dismiss" label="不应用，归档提案" variant="secondary" disabled={!online() || busy() || editing() || needsReload()} onPress={() => void commit("dismiss")} />
              </If>
            </Card>
          </If>
          <If when={tab() === "rules" || proposal() !== undefined}>
            <Card title={tab() === "rules" ? "行为规则与长期记忆" : "应用后的完整文档"} subtitle="保存会替换完整文档；Router 空闲后重新加载。离开本页会放弃未保存草稿。">
              <Segmented testID="review-target" options={targets} value={target()} onChange={v => { if (!editing() && !busy()) { target.set(v); resetDraft(); } }} />
              <If when={editing()} else={<Field value={info()?.[target()] ?? ""} readonly multiline numberOfLines={16} onChange={() => {}} />}>
                <Field testID="review-editor" value={draft()} onChange={draft.set} multiline numberOfLines={16} disabled={busy()} submitBehavior="newline" />
              </If>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <If when={!editing()} else={<>
                  <Button testID="review-save" label={tab() === "rules" ? "保存文档" : "保存完整文档并归档提案"} disabled={!online() || busy() || needsReload() || loadedVault() !== vaultId() || (tab() === "proposals" && !draft().trim())} onPress={() => void commit(tab() === "rules" ? "save" : "apply")} />
                  <Button testID="review-cancel" label="放弃草稿" variant="secondary" disabled={busy()} onPress={() => { resetDraft(); void load(true); }} />
                </>}>
                  <Button testID="review-edit" label={tab() === "rules" ? "编辑" : "编辑并审阅应用"} icon="edit" variant="secondary" disabled={!online() || busy() || needsReload() || loadedVault() !== vaultId()} onPress={() => { draft.set(info()?.[target()] ?? ""); editing.set(true); }} />
                </If>
              </View>
            </Card>
          </If>
        </If>
      </View>
    </Scroll>
  );
}
