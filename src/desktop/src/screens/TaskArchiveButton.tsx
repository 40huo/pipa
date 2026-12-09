import { cleanup, effect, signal, Text, untracked, View } from "nsh";
import { connStatus, daemonStatus, getTransport, refreshWorkspace } from "../client/store";
import type { TaskArchivePreview } from "../client/types";
import { Button, colors, Dialog, isTerminal, toast } from "../ui";

export function TaskArchiveButton() {
  const plan = signal<TaskArchivePreview | null>(null);
  const open = signal(false);
  const busy = signal(false);
  const error = signal("");
  let generation = 0;
  let vaultId: string | undefined;
  const online = () => connStatus() === "connected" && !!daemonStatus()?.vaultId;
  effect(() => {
    const id = daemonStatus()?.vaultId;
    if (id === vaultId) return;
    vaultId = id;
    generation++;
    untracked(() => { open.set(false); busy.set(false); plan.set(null); error.set(""); });
  });
  cleanup(() => { generation++; });

  async function run(action: "preview" | "archive") {
    const id = vaultId;
    const transport = getTransport();
    if (!online() || !id || id !== daemonStatus()?.vaultId || busy()) return;
    const preview = plan();
    if (action === "archive" && !preview?.ids.length) return;
    const turn = ++generation;
    const current = () => turn === generation && id === daemonStatus()?.vaultId && transport === getTransport();
    open.set(true);
    busy.set(true);
    plan.set(null);
    error.set("");
    try {
      if (action === "preview") {
        const next = await transport.archivePreview(id);
        if (current()) plan.set(next);
      } else if (preview) {
        const result = await transport.archiveTasks(id, preview.revision);
        if (!current()) return;
        open.set(false);
        void refreshWorkspace();
        void toast({ kind: "success", title: `已归档 ${result.count} 项任务`, description: "任务笔记已移入 60-Archive/。" });
      }
    } catch (cause) {
      if (current()) error.set(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (current()) busy.set(false);
    }
  }
  const close = () => { if (!busy()) open.set(false); };
  return <>
    <Button testID="tasks-archive-btn" label="归档" variant="secondary" size={isTerminal ? "small" : "regular"} disabled={!online() || busy()} onPress={() => void run("preview")} />
    <Dialog open={open()} onClose={close} title="归档已结束任务" description="预览 30 天前结束的已完成／已取消任务。运行中或排队的派工不动；只移动笔记，不删除产物。"
      footer={<>
        <Button label="关闭" variant="secondary" disabled={busy()} onPress={close} />
        <If when={error()}>
          <Button label="重新预览" variant="secondary" disabled={!online() || busy()} onPress={() => void run("preview")} />
        </If>
        <Button testID="tasks-archive-confirm" label="确认归档" disabled={!online() || !plan()?.ids.length || busy()} onPress={() => void run("archive")} />
      </>}>
      <View style={{ gap: 6 }}>
        <If when={busy()}><Text style={{ color: colors.muted }}>正在处理…</Text></If>
        <If when={error()}><Text style={{ color: colors.muted }}>{error()}</Text></If>
        <If when={plan()}>
          <Text style={{ color: colors.text }}>{plan()?.ids.length ? `可归档 ${plan()?.ids.length} 项任务` : "没有符合条件的任务"}</Text>
          <Text style={{ color: colors.muted }}>{plan()?.ids.slice(0, 8).join("、")}{(plan()?.ids.length ?? 0) > 8 ? " 等" : ""}</Text>
        </If>
      </View>
    </Dialog>
  </>;
}
