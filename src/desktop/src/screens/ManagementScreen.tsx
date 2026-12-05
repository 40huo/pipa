import { cleanup, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { connStatus, daemonStatus, getTransport } from "../client/store";
import type { ConnectorDefinition, ManagementChange, ManagementInfo, ManagedRole } from "../client/types";
import { Badge, Button, Card, colors, Field, scrollbarTheme, Segmented, confirmAlert } from "../ui";

const tabs = [{ value: "roles", label: "角色" }, { value: "connectors", label: "采集来源" }] as const;
type Editor = { kind: "role"; original?: ManagedRole; name: string; description: string; body: string } | { kind: "connector"; original?: string; definition: ConnectorDefinition };

export function ManagementScreen() {
  const tab = signal<"roles" | "connectors">("roles");
  const info = signal<ManagementInfo | null>(null);
  const editor = signal<Editor | null>(null);
  const busy = signal(false);
  const error = signal("");
  const notice = signal("");
  const stale = signal(false);
  let generation = 0;
  let loadedVault: string | undefined;
  let transport: ReturnType<typeof getTransport> | undefined;
  let connected = false;
  const online = () => connStatus() === "connected" && !!daemonStatus()?.vaultId;
  const canChange = () => online() && !busy() && !stale() && !!info() && loadedVault === daemonStatus()?.vaultId;

  async function reload() {
    const id = daemonStatus()?.vaultId;
    if (!id || !online() || busy() || editor()) return;
    const g = ++generation;
    const t = getTransport();
    busy.set(true); error.set("");
    try {
      const next = await t.managementGet(id);
      if (g === generation && id === daemonStatus()?.vaultId && t === getTransport()) {
        info.set(next); stale.set(false);
      }
    } catch (e) { if (g === generation) error.set(String((e as Error).message ?? e)); }
    finally { if (g === generation) busy.set(false); }
  }
  effect(() => {
    const id = daemonStatus()?.vaultId;
    const ready = online();
    const t = getTransport();
    untracked(() => {
      const changed = id !== loadedVault || t !== transport;
      const reconnect = ready && !connected;
      connected = ready;
      if (changed) {
        generation++; loadedVault = id; transport = t;
        info.set(null); editor.set(null); busy.set(false); error.set(""); notice.set(""); stale.set(false);
      }
      if (ready && (changed || reconnect) && !editor()) void reload();
    });
  });
  cleanup(() => { generation++; });

  async function submit(change: ManagementChange, confirmation?: string) {
    const id = loadedVault;
    const t = getTransport();
    if (!id || !canChange()) return;
    const g = ++generation;
    busy.set(true); error.set(""); notice.set("");
    try {
      if (confirmation) {
        const result = await confirmAlert({ title: confirmation, description: "此操作改变当前 Vault 的配置。", actions: [{ id: "cancel", label: "取消", role: "cancel" }, { id: "confirm", label: "确认", role: "destructive" }] });
        if (result.action !== "confirm") return;
      }
      if (g !== generation || id !== daemonStatus()?.vaultId || t !== getTransport() || !online()) return;
      await t.managementChange(id, change);
      if (g !== generation || id !== daemonStatus()?.vaultId) return;
      editor.set(null); stale.set(true); busy.set(false);
      await reload();
      if (generation === g + 1 && !error()) notice.set("配置已保存");
    } catch (e) {
      if (g === generation) { stale.set(true); error.set(`${String((e as Error).message ?? e)}。请刷新后核对配置。`); }
    } finally { if (g === generation) busy.set(false); }
  }
  function save() {
    const e = editor(); const data = info();
    if (!e || !data) return;
    if (e.kind === "role") void submit(e.original
      ? { kind: "role.edit", name: e.name, description: e.description, body: e.body, revision: e.original.revision }
      : { kind: "role.create", name: e.name, description: e.description, body: e.body });
    else void submit({ kind: "connector.save", revision: data.connectorRevision, definition: e.definition });
  }
  function roleField(key: "name" | "description" | "body", value: string) {
    const e = editor(); if (e?.kind === "role") editor.set({ ...e, [key]: value });
  }
  function connectorField(key: "id" | "run" | "items" | "if" | "timeoutSeconds", value: string) {
    const e = editor(); if (e?.kind === "connector") editor.set({ ...e, definition: { ...e.definition, [key]: key === "timeoutSeconds" ? (value ? Number(value) : undefined) : value } });
  }
  function mappingField(key: "id" | "title" | "url" | "time", value: string) {
    const e = editor(); if (e?.kind === "connector") editor.set({ ...e, definition: { ...e.definition, map: { ...e.definition.map, [key]: value } } });
  }
  const roleDraft = () => { const e = editor(); return e?.kind === "role" ? e : undefined; };
  const connectorDraft = () => { const e = editor(); return e?.kind === "connector" ? e : undefined; };
  const connectorEditable = () => canChange() && !info()?.connectorError;
  return <Scroll style={{ flex: 1, backgroundColor: colors.background }} scrollbar={scrollbarTheme}>
    <View style={{ padding: 24, gap: 16, maxWidth: 920 }}>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Segmented testID="management-tab" options={tabs} value={tab()} onChange={v => { if (!editor() && !busy()) tab.set(v); }} />
        <Button label="刷新" icon="refresh" variant="secondary" disabled={!online() || !!editor()} busy={busy()} onPress={() => void reload()} />
      </View>
      <If when={!online()}><Text style={{ color: colors.muted }}>后台未连接，暂不可修改配置。</Text></If>
      <If when={error()}><Text style={{ color: colors.muted }}>{error()}</Text></If>
      <If when={notice()}><Text style={{ color: colors.text }}>{notice()}</Text></If>
      <If when={editor()} else={<>
        <If when={tab() === "roles"}>
          <Card title="角色" subtitle="普通角色可新建、修改说明和正文；能力声明及受信角色仍由本机配置维护。">
            <Button label="新建角色" testID="management-new-role" icon="plus" disabled={!canChange()} onPress={() => editor.set({ kind: "role", name: "", description: "", body: "" })} />
            <Each of={info()?.roles ?? []}>{r => <View style={{ paddingVertical: 10, gap: 6, borderBottomWidth: 1, borderBottomColor: colors.line }}>
              <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}><Text style={{ color: colors.text, fontWeight: "600" }}>{r().name}</Text><Badge label={r().trusted ? "已受信" : r().builtin ? "内置" : "默认限制"} tone={r().trusted ? "warn" : "neutral"} /></View>
              <Text style={{ color: colors.text }}>{r().description}</Text>
              <Text style={{ color: colors.muted }}>继承：{r().extends ?? "无"} · 配置工具：{r().effective.tools.join("、")} · 限时 {r().effective.maxMinutes} 分钟</Text>
              <If when={r().error}><Text style={{ color: colors.muted }}>{r().error}</Text></If>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Button label="编辑正文" testID={`management-role-edit-${r().name}`} variant="secondary" disabled={!canChange() || r().builtin || r().trusted} onPress={() => editor.set({ kind: "role", original: r(), name: r().name, description: r().description, body: r().body })} />
                <Button label="删除" variant="secondary" disabled={!canChange() || r().builtin || r().trusted} onPress={() => void submit({ kind: "role.delete", name: r().name, revision: r().revision }, `删除角色 ${r().name}？`)} />
              </View>
            </View>}</Each>
          </Card>
        </If>
        <If when={tab() === "connectors"}>
          <Card title="采集来源" subtitle="保存定义不执行命令，且撤销旧授权。新增授权仍由已有本机配置流程完成。">
            <If when={info()?.connectorError}><Text style={{ color: colors.muted }}>{info()?.connectorError}</Text></If>
            <Button label="新建来源" testID="management-new-connector" icon="plus" disabled={!connectorEditable()} onPress={() => editor.set({ kind: "connector", definition: { id: "", run: "", map: { id: "", title: "" } } })} />
            <Each of={info()?.connectors ?? []}>{c => <View style={{ paddingVertical: 10, gap: 6, borderBottomWidth: 1, borderBottomColor: colors.line }}>
              <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}><Text style={{ color: colors.text, fontWeight: "600" }}>{c().id}</Text><Badge label={c().authorized ? "已授权" : "未授权"} tone={c().authorized ? "warn" : "neutral"} /></View>
              <Field value={c().run} readonly multiline numberOfLines={2} onChange={() => {}} />
              <Text style={{ color: colors.muted }}>{c().health?.lastError ?? c().health?.skipped ?? c().health?.lastOk ?? "暂无运行记录"}</Text>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Button label="编辑" testID={`management-connector-edit-${c().id}`} variant="secondary" disabled={!connectorEditable()} onPress={() => { const { authorized, health, ...definition } = c(); editor.set({ kind: "connector", original: c().id, definition }); }} />
                <Button label="撤销授权" testID={`management-revoke-${c().id}`} variant="secondary" disabled={!connectorEditable() || !c().authorized} onPress={() => void submit({ kind: "connector.revoke", id: c().id, revision: info()!.connectorRevision })} />
                <Button label="删除" variant="secondary" disabled={!connectorEditable()} onPress={() => void submit({ kind: "connector.delete", id: c().id, revision: info()!.connectorRevision }, `删除来源 ${c().id}？`)} />
              </View>
            </View>}</Each>
          </Card>
        </If>
      </>}>
        <If when={roleDraft()}><Card title="角色正文" subtitle="离开页面会丢弃未保存草稿。">
          <Field testID="management-role-name" value={roleDraft()?.name ?? ""} placeholder="角色名称" readonly={!!roleDraft()?.original} onChange={v => roleField("name", v)} />
          <Field testID="management-role-description" value={roleDraft()?.description ?? ""} placeholder="说明" onChange={v => roleField("description", v)} />
          <Field testID="management-role-body" value={roleDraft()?.body ?? ""} placeholder="正文" multiline numberOfLines={8} submitBehavior="newline" onChange={v => roleField("body", v)} />
        </Card></If>
        <If when={connectorDraft()}><Card title="采集定义" subtitle="保存后须重新审阅本机授权；此页不会启动采集。">
          <Each of={["id", "run", "items", "if", "timeoutSeconds"] as const}>{key => <View style={{ gap: 4 }}><Text style={{ color: colors.muted }}>{key()}</Text><Field value={String(connectorDraft()?.definition[key()] ?? "")} readonly={key() === "id" && !!connectorDraft()?.original} onChange={v => connectorField(key(), v)} /></View>}</Each>
          <Each of={["id", "title", "url", "time"] as const}>{key => <View style={{ gap: 4 }}><Text style={{ color: colors.muted }}>map.{key()}</Text><Field value={connectorDraft()?.definition.map[key()] ?? ""} onChange={v => mappingField(key(), v)} /></View>}</Each>
        </Card></If>
        <View style={{ flexDirection: "row", gap: 8 }}><Button label="保存" testID="management-save" disabled={!canChange()} onPress={save} /><Button label="放弃草稿" variant="secondary" disabled={busy()} onPress={() => { editor.set(null); void reload(); }} /></View>
      </If>
    </View>
  </Scroll>;
}
