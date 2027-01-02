import { errorMessage } from "@/lib/utils.ts";
import type {
  ImChannelKind,
  ImChannelProfile,
  ImIngressMode,
  LlmProviderProfile,
  ScheduleKind,
} from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toastManager } from "@/components/ui/toast.tsx";
import { api, qk } from "../../lib/query.ts";
import { rpcCall } from "../../lib/rpc.ts";

export type StudioTab = "agents" | "automations" | "models" | "integrations" | "system";

const STUDIO_SECTIONS: Record<StudioTab, { title: string; description: string }> = {
  agents: {
    title: "角色与能力",
    description: "管理总管家、Worker 角色、Skills、MCP 与无密钥能力包",
  },
  automations: {
    title: "自动化",
    description: "条件唤醒 · 定时采集 · 汇报模板",
  },
  models: {
    title: "模型与节点",
    description: "管理 LLM 供应商、真实费用与缓存命中率、全局预算护栏及执行节点",
  },
  integrations: {
    title: "外部通道",
    description: "管理飞书、钉钉、Telegram 与 Webhook 推送通道",
  },
  system: {
    title: "系统与导出",
    description: "查看运行时信息并导出全量 Markdown 与 JSON 数据",
  },
};

export interface StudioPageProps {
  activeTab: StudioTab;
}

export function useStudio({ activeTab }: StudioPageProps) {
  const qc = useQueryClient();
  const sectionMeta = STUDIO_SECTIONS[activeTab];

  const rolesQuery = useQuery({ queryKey: qk.roles(), queryFn: api.roles });
  const projectsQuery = useQuery({ queryKey: qk.projects(), queryFn: api.projects });
  const tasksQuery = useQuery({ queryKey: qk.tasks(), queryFn: () => api.tasks() });
  const wakeupsQuery = useQuery({ queryKey: qk.wakeups(), queryFn: () => api.wakeups() });
  const cadencesQuery = useQuery({ queryKey: qk.cadences(), queryFn: api.cadences });
  const presetsQuery = useQuery({ queryKey: qk.cadencePresets(), queryFn: api.cadencePresets });
  const schedulesQuery = useQuery({ queryKey: qk.schedules(), queryFn: api.schedules });
  const [usageDays, setUsageDays] = useState(30);
  const llmQuery = useQuery({ queryKey: qk.llm(), queryFn: api.llm });
  const runtimesQuery = useQuery({ queryKey: qk.runtimes(), queryFn: api.runtimes });
  const usageSummaryQuery = useQuery({
    queryKey: qk.usageSummary(usageDays),
    queryFn: () => api.usageSummary(usageDays),
    enabled: activeTab === "models",
  });
  const imQuery = useQuery({ queryKey: qk.im(), queryFn: api.im });
  const notificationPolicyQuery = useQuery({
    queryKey: qk.notificationPolicy(),
    queryFn: api.notificationPolicy,
    enabled: activeTab === "integrations",
  });
  const settingsQuery = useQuery({ queryKey: qk.settings(), queryFn: api.settings });

  const showNotice = (tone: "success" | "info" | "danger", msg: string) => {
    toastManager.add({
      title: msg,
      type: tone === "danger" ? "error" : tone,
    });
  };

  // === Automations ===
  const [wakeupCreateOpen, setWakeupCreateOpen] = useState(false);
  const [collectorCreateOpen, setCollectorCreateOpen] = useState(false);
  const [schedDialogOpen, setSchedDialogOpen] = useState(false);

  const wakeupStats = useMemo(() => {
    const list = wakeupsQuery.data ?? [];
    return {
      active: list.filter((w) => w.status === "active").length,
      condition: list.filter((w) => w.status === "active" && w.kind === "condition").length,
      timed: list.filter((w) => w.status === "active" && w.kind !== "condition").length,
      fired: list.filter((w) => w.firedCount > 0 || w.status === "fired").length,
    };
  }, [wakeupsQuery.data]);
  const [schedTitle, setSchedTitle] = useState("");
  const [schedKind, setSchedKind] = useState<ScheduleKind>("every");
  const [schedExpr, setSchedExpr] = useState("1h");
  const [schedProjectId, setSchedProjectId] = useState("personal-ops");
  const [schedRoleId, setSchedRoleId] = useState("concierge");
  const [schedPrompt, setSchedPrompt] = useState("");

  const projectItems = useMemo(
    () => (projectsQuery.data ?? []).map((p) => ({ value: p.id, label: p.title })),
    [projectsQuery.data],
  );
  const roleItems = useMemo(
    () => [
      { value: "concierge", label: "总管家（默认）" },
      ...(rolesQuery.data ?? [])
        .filter((r) => r.kind !== "concierge")
        .map((r) => ({ value: r.id, label: r.name })),
    ],
    [rolesQuery.data],
  );

  const createScheduleMutation = useMutation({
    mutationFn: () =>
      rpcCall(
        "schedules.create",
        {
          projectId: schedProjectId || "personal-ops",
          spec: {
            title: schedTitle.trim(),
            kind: schedKind,
            expr: schedExpr.trim(),
            timezone: "Asia/Shanghai",
            roleId: schedRoleId === "concierge" ? null : schedRoleId,
            wakePrompt: schedPrompt.trim() || schedTitle.trim(),
          },
        },
        { mutate: true },
      ),
    onSuccess: () => {
      setSchedDialogOpen(false);
      setSchedTitle("");
      setSchedPrompt("");
      void qc.invalidateQueries({ queryKey: qk.schedules() });
      showNotice("success", "已创建定时日程");
    },
    onError: (err) => showNotice("danger", errorMessage(err)),
  });

  // === Models ===
  const [llmEditor, setLlmEditor] = useState<{ provider?: LlmProviderProfile } | null>(null);

  // === Integrations ===
  const [imDialogOpen, setImDialogOpen] = useState(false);
  const [imEditingId, setImEditingId] = useState<string | null>(null);
  const [imName, setImName] = useState("");
  const [imKind, setImKindState] = useState<ImChannelKind>("feishu");
  const [imIngressMode, setImIngressMode] = useState<ImIngressMode>("webhook");
  const [imUrl, setImUrl] = useState("");
  const [imChatId, setImChatId] = useState("");
  const [imAppId, setImAppId] = useState("");
  const [imSecret, setImSecret] = useState("");
  const [imAllowedSenders, setImAllowedSenders] = useState("");

  const setImKind = (nextKind: ImChannelKind) => {
    setImKindState(nextKind);
    setImIngressMode((prev) => {
      if (prev === "polling" && nextKind !== "telegram") return "webhook";
      if (prev === "stream" && nextKind !== "feishu" && nextKind !== "dingtalk") return "webhook";
      return prev;
    });
  };

  const openCreateImDialog = () => {
    setImEditingId(null);
    setImName("");
    setImKindState("feishu");
    setImIngressMode("webhook");
    setImUrl("");
    setImChatId("");
    setImAppId("");
    setImSecret("");
    setImAllowedSenders("");
    setImDialogOpen(true);
  };

  const openEditImDialog = (ch: ImChannelProfile) => {
    setImEditingId(ch.id);
    setImName(ch.name);
    setImKindState(ch.kind);
    setImIngressMode(ch.ingressMode ?? "webhook");
    setImUrl(ch.endpointUrl);
    setImChatId(ch.chatId ?? "");
    setImAppId(ch.appId ?? "");
    setImSecret("");
    setImAllowedSenders((ch.allowedSenderIds ?? []).join(", "));
    setImDialogOpen(true);
  };

  const saveImMutation = useMutation({
    mutationFn: () => {
      const allowedSenderIds = imAllowedSenders
        .split(/[,，\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      return rpcCall(
        "im.upsert",
        {
          ...(imEditingId ? { id: imEditingId } : {}),
          name: imName.trim(),
          kind: imKind,
          ingressMode: imIngressMode,
          endpointUrl: imUrl.trim(),
          chatId: imChatId.trim(),
          appId: imAppId.trim(),
          secret: imSecret.trim() || undefined,
          allowedSenderIds,
          enabled: true,
        },
        { mutate: true },
      );
    },
    onSuccess: () => {
      setImDialogOpen(false);
      setImEditingId(null);
      setImName("");
      setImUrl("");
      setImChatId("");
      setImAppId("");
      setImSecret("");
      setImAllowedSenders("");
      void qc.invalidateQueries({ queryKey: qk.im() });
      showNotice("success", "推送通道已保存");
    },
    onError: (err) => showNotice("danger", errorMessage(err)),
  });

  const installedCadenceIds = new Set((cadencesQuery.data ?? []).map((c) => c.id));
  const installedSlugs = new Set((cadencesQuery.data ?? []).map((c) => c.slug));

  return {
    activeTab, qc, sectionMeta, rolesQuery, llmQuery, settingsQuery, showNotice,
    setWakeupCreateOpen, llmEditor, setLlmEditor, setImDialogOpen, openCreateImDialog,
    automations: {
      qc, rolesQuery, projectsQuery, tasksQuery, cadencesQuery, presetsQuery, schedulesQuery,
      showNotice, wakeupCreateOpen, setWakeupCreateOpen, collectorCreateOpen,
      setCollectorCreateOpen, setSchedDialogOpen, wakeupStats, installedCadenceIds, installedSlugs,
    },
    models: {
      qc, llmQuery, runtimesQuery, usageSummaryQuery, usageDays, setUsageDays, showNotice, setLlmEditor,
    },
    integrations: {
      qc, imQuery, notificationPolicyQuery, showNotice, setImDialogOpen, openCreateImDialog,
      openEditImDialog,
    },
    schedule: {
      schedDialogOpen, setSchedDialogOpen, schedTitle, setSchedTitle, schedKind, setSchedKind,
      schedExpr, setSchedExpr, schedProjectId, setSchedProjectId, schedRoleId, setSchedRoleId,
      schedPrompt, setSchedPrompt, projectItems, roleItems, createScheduleMutation,
    },
    channel: {
      imDialogOpen, setImDialogOpen, imEditingId, imName, setImName, imKind, setImKind,
      imIngressMode, setImIngressMode, imUrl, setImUrl, imChatId, setImChatId,
      imAppId, setImAppId, imSecret, setImSecret, imAllowedSenders, setImAllowedSenders,
      saveImMutation,
    },
  };
}
