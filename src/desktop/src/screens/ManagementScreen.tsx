import { cleanup, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { connStatus, daemonStatus, getTransport } from "../client/store";
import type { ManagementChange, ManagementInfo, ManagedRole, McpDef } from "../client/types";
import { Badge, Button, Card, colors, confirmAlert, Field, scrollbarTheme, Select, Toggle, Well } from "../ui";

const THINKING_OPTIONS = [
  { value: "", label: "继承默认" },
  { value: "off", label: "off" },
  { value: "minimal", label: "minimal" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
  { value: "max", label: "max" },
];

const PROMPT_OPTIONS = [
  { value: "append", label: "append（追加到系统提示词）" },
  { value: "replace", label: "replace（完全替换）" },
];

interface RoleDraft {
  original?: ManagedRole;
  name: string;
  description: string;
  extends: string;
  model: string;
  thinking: string;
  maxMinutes: string;
  prompt: "append" | "replace";
  allowDone: boolean;
  trusted: boolean;
  tools: string[];
  skills: string[];
  mcpJson: string;
  body: string;
}

function emptyDraft(): RoleDraft {
  return {
    name: "",
    description: "",
    extends: "base",
    model: "",
    thinking: "",
    maxMinutes: "",
    prompt: "append",
    allowDone: false,
    trusted: false,
    tools: ["read", "ls", "write", "edit"],
    skills: [],
    mcpJson: "",
    body: "",
  };
}

function draftFromRole(role: ManagedRole): RoleDraft {
  return {
    original: role,
    name: role.name,
    description: role.description,
    extends: role.extends ?? "",
    model: role.model ?? "",
    thinking: role.thinking ?? "",
    maxMinutes: role.maxMinutes !== undefined ? String(role.maxMinutes) : "",
    prompt: role.prompt ?? "append",
    allowDone: role.allowDone === true,
    trusted: role.trusted === true,
    tools: role.tools ? [...role.tools] : [...role.effective.tools],
    skills: [...role.skills],
    mcpJson: role.mcp.length > 0 ? JSON.stringify(role.mcp, null, 2) : "",
    body: role.body,
  };
}

export function ManagementScreen() {
  const info = signal<ManagementInfo | null>(null);
  const editor = signal<RoleDraft | null>(null);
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
    busy.set(true);
    error.set("");
    try {
      const next = await t.managementGet(id);
      if (g === generation && id === daemonStatus()?.vaultId && t === getTransport()) {
        info.set(next);
        stale.set(false);
      }
    } catch (e) {
      if (g === generation) error.set(String((e as Error).message ?? e));
    } finally {
      if (g === generation) busy.set(false);
    }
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
        generation++;
        loadedVault = id;
        transport = t;
        info.set(null);
        editor.set(null);
        busy.set(false);
        error.set("");
        notice.set("");
        stale.set(false);
      }
      if (ready && (changed || reconnect) && !editor()) void reload();
    });
  });
  cleanup(() => {
    generation++;
  });

  async function submit(change: ManagementChange, confirmation?: { title: string; description: string; destructive?: boolean }) {
    const id = loadedVault;
    const t = getTransport();
    if (!id || !canChange()) return;
    const g = ++generation;
    busy.set(true);
    error.set("");
    notice.set("");
    try {
      if (confirmation) {
        const result = await confirmAlert({
          title: confirmation.title,
          description: confirmation.description,
          actions: [
            { id: "cancel", label: "取消", role: "cancel" },
            { id: "confirm", label: "确认", role: confirmation.destructive ? "destructive" : "default" },
          ],
        });
        if (result.action !== "confirm") return;
      }
      if (g !== generation || id !== daemonStatus()?.vaultId || t !== getTransport() || !online()) return;
      await t.managementChange(id, change);
      if (g !== generation || id !== daemonStatus()?.vaultId) return;
      editor.set(null);
      stale.set(true);
      busy.set(false);
      await reload();
      if (generation === g + 1 && !error()) notice.set("角色配置已保存");
    } catch (e) {
      if (g === generation) {
        stale.set(true);
        error.set(`${String((e as Error).message ?? e)}。请刷新后核对配置。`);
      }
    } finally {
      if (g === generation) busy.set(false);
    }
  }

  function patchDraft(patch: Partial<RoleDraft>) {
    const d = editor();
    if (d) editor.set({ ...d, ...patch });
  }

  function toggleListItem(list: string[], item: string): string[] {
    return list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
  }

  function save() {
    const d = editor();
    if (!d) return;
    let parsedMcp: McpDef[] = [];
    if (d.mcpJson.trim()) {
      try {
        const raw = JSON.parse(d.mcpJson);
        if (!Array.isArray(raw)) throw new Error("MCP 配置必须是 JSON 数组");
        parsedMcp = raw as McpDef[];
      } catch (e) {
        error.set(`MCP JSON 格式无效：${String((e as Error).message ?? e)}`);
        return;
      }
    }
    let maxMinutes: number | undefined;
    if (d.maxMinutes.trim()) {
      const n = Number(d.maxMinutes.trim());
      if (!Number.isFinite(n) || n <= 0) {
        error.set("单次时限必须是大于 0 的分钟数");
        return;
      }
      maxMinutes = Math.round(n);
    }
    const isBuiltin = d.original?.builtin === true;
    const change: ManagementChange = {
      kind: "role.save",
      ...(d.original ? { revision: d.original.revision } : {}),
      ...(!isBuiltin ? { trusted: d.trusted } : {}),
      input: {
        name: d.name.trim(),
        description: d.description.trim(),
        ...(d.extends.trim() ? { extends: d.extends.trim() } : {}),
        ...(d.model.trim() ? { model: d.model.trim() } : {}),
        ...(d.thinking.trim() ? { thinking: d.thinking.trim() } : {}),
        ...(maxMinutes !== undefined ? { maxMinutes } : {}),
        prompt: d.prompt,
        allowDone: d.allowDone,
        tools: d.tools,
        skills: d.skills,
        mcp: parsedMcp,
        body: d.body,
      },
    };
    const needTrustConfirm = !isBuiltin && d.trusted && !d.original?.trusted;
    void submit(
      change,
      needTrustConfirm
        ? {
            title: `将角色「${d.name.trim()}」设为本机受信？`,
            description: "受信后该角色在本机可使用其声明的 bash、grep、find、skills 与 MCP 能力（授权仅存 .pipa/local.json）。",
          }
        : undefined,
    );
  }

  const extendsOptions = () => {
    const currentName = editor()?.name;
    const roles = (info()?.roles ?? []).filter((r) => r.name !== currentName && r.name !== "router");
    return [
      { value: "", label: "不继承" },
      ...roles.map((r) => ({ value: r.name, label: r.name, detail: r.description })),
    ];
  };

  return (
    <Scroll style={{ flex: 1, backgroundColor: colors.background }} scrollbar={scrollbarTheme}>
      <View style={{ padding: 24, gap: 16, maxWidth: 920 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <View style={{ gap: 2 }}>
            <Text style={{ fontSize: 15, fontWeight: "600", color: colors.text }}>角色与能力管理</Text>
            <Text style={{ fontSize: 12, color: colors.muted }}>
              定义保存在 Vault 的 90-Meta/roles/；本机受信授权仅存于 .pipa/local.json，定时采集等均通过派发角色 Worker 完成。
            </Text>
          </View>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Button
              label="刷新"
              icon="refresh"
              variant="secondary"
              disabled={!online() || !!editor()}
              busy={busy()}
              onPress={() => void reload()}
            />
            <If when={!editor()}>
              <Button
                label="新建角色"
                testID="management-new-role"
                icon="plus"
                variant="primary"
                disabled={!canChange()}
                onPress={() => {
                  error.set("");
                  notice.set("");
                  editor.set(emptyDraft());
                }}
              />
            </If>
          </View>
        </View>

        <If when={!online()}>
          <Text style={{ color: colors.muted }}>后台未连接，暂不可修改角色配置。</Text>
        </If>
        <If when={error()}>
          <Well padding={10}>
            <Text style={{ fontSize: 12.5, color: colors.danger }}>{error()}</Text>
          </Well>
        </If>
        <If when={notice()}>
          <Well padding={10}>
            <Text style={{ fontSize: 12.5, color: colors.text }}>{notice()}</Text>
          </Well>
        </If>

        <If
          when={editor()}
          else={
            <Card title={`全部角色 (${info()?.roles.length ?? 0})`} subtitle="Router 在派发任务或定时监控子任务时可按角色名指定执行者">
              <Each of={info()?.roles ?? []}>
                {(r) => (
                  <View style={{ paddingVertical: 12, gap: 8, borderBottomWidth: 1, borderBottomColor: colors.line }}>
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                        <Text style={{ fontSize: 14, color: colors.text, fontWeight: "600" }}>{r().name}</Text>
                        <Badge
                          label={r().builtin ? "内置" : r().trusted ? "本机已受信" : "默认受限"}
                          tone={r().builtin ? "neutral" : r().trusted ? "warn" : "info"}
                        />
                        <If when={r().effective.allowDone}>
                          <Badge label="允许自完成 (done)" tone="up" />
                        </If>
                        <If when={r().effective.model}>
                          <Badge label={r().effective.model!} tone="neutral" />
                        </If>
                      </View>
                      <View style={{ flexDirection: "row", gap: 6 }}>
                        <If when={!r().builtin}>
                          <Button
                            label={r().trusted ? "撤销受信" : "授予本机受信"}
                            testID={`management-role-trust-${r().name}`}
                            variant="secondary"
                            size="small"
                            disabled={!canChange()}
                            onPress={() =>
                              void submit(
                                { kind: "role.trust", name: r().name, trusted: !r().trusted },
                                !r().trusted
                                  ? {
                                      title: `授予角色「${r().name}」本机受信权限？`,
                                      description: "开启后该角色的 Worker 将允许使用其配置的 bash、grep、find、skills 与 MCP 工具。",
                                    }
                                  : undefined,
                              )
                            }
                          />
                        </If>
                        <Button
                          label="编辑角色"
                          testID={`management-role-edit-${r().name}`}
                          variant="secondary"
                          size="small"
                          disabled={!canChange()}
                          onPress={() => {
                            error.set("");
                            notice.set("");
                            editor.set(draftFromRole(r()));
                          }}
                        />
                        <If when={!r().builtin}>
                          <Button
                            label="删除"
                            testID={`management-role-delete-${r().name}`}
                            variant="danger"
                            size="small"
                            disabled={!canChange()}
                            onPress={() =>
                              void submit(
                                { kind: "role.delete", name: r().name, revision: r().revision },
                                {
                                  title: `删除角色「${r().name}」？`,
                                  description: "将从 Vault 删除该角色文件，并撤销其本机受信授权。",
                                  destructive: true,
                                },
                              )
                            }
                          />
                        </If>
                      </View>
                    </View>

                    <If when={r().description}>
                      <Text style={{ fontSize: 13, color: colors.text }}>{r().description}</Text>
                    </If>

                    <Text style={{ fontSize: 12, color: colors.muted }}>
                      继承：{r().extends ?? "无"} · 声明工具：{r().effective.tools.join("、") || "无"} · Skills：{r().effective.skills.join("、") || "无"} · MCP：{r().effective.mcp.join("、") || "无"} · 时限 {r().effective.maxMinutes} 分钟
                    </Text>
                    <If when={r().error}>
                      <Text style={{ fontSize: 12, color: colors.danger }}>{r().error}</Text>
                    </If>
                  </View>
                )}
              </Each>
            </Card>
          }
        >
          {(d) => (
            <View style={{ gap: 14 }}>
              <Card
                title={d().original ? `编辑角色：${d().original!.name}` : "新建角色"}
                subtitle="工具、skills、MCP、模型与直接完成权限均存入 Vault 角色文件；离开页面会丢弃未保存草稿。"
              >
                <View style={{ gap: 12 }}>
                  <View style={{ flexDirection: "row", gap: 10 }}>
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={{ fontSize: 12, color: colors.muted }}>角色名称（英文/数字/连字符）</Text>
                      <Field
                        testID="management-role-name"
                        value={d().name}
                        placeholder="例如 finance-analyst"
                        readonly={!!d().original}
                        onChange={(v) => patchDraft({ name: v })}
                      />
                    </View>
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={{ fontSize: 12, color: colors.muted }}>继承自（extends）</Text>
                      <Select options={extendsOptions()} value={d().extends} onChange={(v) => patchDraft({ extends: v })} />
                    </View>
                  </View>

                  <View style={{ gap: 4 }}>
                    <Text style={{ fontSize: 12, color: colors.muted }}>角色说明（Router 据此决定派发给谁）</Text>
                    <Field
                      testID="management-role-description"
                      value={d().description}
                      placeholder="例如：负责查询 BTC 等金融行情数据并整理分析报告"
                      onChange={(v) => patchDraft({ description: v })}
                    />
                  </View>

                  <View style={{ flexDirection: "row", gap: 10 }}>
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={{ fontSize: 12, color: colors.muted }}>覆盖模型（可选，如 provider/model）</Text>
                      <Field
                        value={d().model}
                        placeholder="留空继承默认模型"
                        onChange={(v) => patchDraft({ model: v })}
                      />
                    </View>
                    <View style={{ width: 140, gap: 4 }}>
                      <Text style={{ fontSize: 12, color: colors.muted }}>思考深度</Text>
                      <Select options={THINKING_OPTIONS} value={d().thinking} onChange={(v) => patchDraft({ thinking: v })} />
                    </View>
                    <View style={{ width: 120, gap: 4 }}>
                      <Text style={{ fontSize: 12, color: colors.muted }}>时限（分钟）</Text>
                      <Field
                        value={d().maxMinutes}
                        placeholder="45"
                        onChange={(v) => patchDraft({ maxMinutes: v })}
                      />
                    </View>
                  </View>

                  <View style={{ gap: 4 }}>
                    <Text style={{ fontSize: 12, color: colors.muted }}>提示词合并模式（prompt）</Text>
                    <Select
                      options={PROMPT_OPTIONS}
                      value={d().prompt}
                      onChange={(v) => patchDraft({ prompt: v === "replace" ? "replace" : "append" })}
                    />
                  </View>

                  <View style={{ gap: 6 }}>
                    <Text style={{ fontSize: 12, color: colors.muted }}>工具权限（默认非受信时仅启用 read / ls / write / edit）</Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      <Each of={info()?.tools ?? ["read", "grep", "find", "ls", "bash", "write", "edit"]}>
                        {(tool) => {
                          const active = () => d().tools.includes(tool());
                          return (
                            <Button
                              testID={`management-tool-${tool()}`}
                              label={tool()}
                              size="small"
                              variant={active() ? "primary" : "secondary"}
                              onPress={() => patchDraft({ tools: toggleListItem(d().tools, tool()) })}
                            />
                          );
                        }}
                      </Each>
                    </View>
                  </View>

                  <View style={{ gap: 6 }}>
                    <Text style={{ fontSize: 12, color: colors.muted }}>Skills（需要本机受信才会加载到 Worker）</Text>
                    <If when={(info()?.skills.length ?? 0) > 0}>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                        <Each of={info()?.skills ?? []}>
                          {(sk) => {
                            const active = () => d().skills.includes(sk().name);
                            return (
                              <Button
                                label={sk().name}
                                size="small"
                                variant={active() ? "primary" : "secondary"}
                                onPress={() => patchDraft({ skills: toggleListItem(d().skills, sk().name) })}
                              />
                            );
                          }}
                        </Each>
                      </View>
                    </If>
                    <Field
                      value={d().skills.join(", ")}
                      placeholder="可选：逗号分隔的 skill 名称或路径"
                      onChange={(v) =>
                        patchDraft({
                          skills: v
                            .split(",")
                            .map((s) => s.trim())
                            .filter(Boolean),
                        })
                      }
                    />
                  </View>

                  <View style={{ gap: 4 }}>
                    <Text style={{ fontSize: 12, color: colors.muted }}>MCP 服务定义（可选 JSON 数组，留空表示无 MCP）</Text>
                    <Field
                      value={d().mcpJson}
                      placeholder='[{"name":"market","command":"npx","args":["-y","..."]}]'
                      multiline
                      numberOfLines={4}
                      submitBehavior="newline"
                      onChange={(v) => patchDraft({ mcpJson: v })}
                    />
                  </View>

                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 13, color: colors.text }}>允许该角色 Worker 直接标完成（allow_done）</Text>
                      <Text style={{ fontSize: 11.5, color: colors.muted }}>
                        默认关闭（完成后进入 review 等待人工验收）；开启后该角色可直接将任务置为 done。
                      </Text>
                    </View>
                    <Toggle
                      testID="management-role-allow-done"
                      value={d().allowDone}
                      label="允许该角色 Worker 直接标完成"
                      onChange={(v) => patchDraft({ allowDone: v })}
                    />
                  </View>

                  <If when={!d().original?.builtin}>
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                      <View style={{ flex: 1 }}>
                        <Text style={{ fontSize: 13, color: colors.text }}>在本机授予受信权限（trustedRoles）</Text>
                        <Text style={{ fontSize: 11.5, color: colors.muted }}>
                          仅存于本机 .pipa/local.json；开启后该角色的 bash、grep、find、skills 与 MCP 才会实际生效。
                        </Text>
                      </View>
                      <Toggle
                        testID="management-role-trusted"
                        value={d().trusted}
                        label="在本机授予受信权限"
                        onChange={(v) => patchDraft({ trusted: v })}
                      />
                    </View>
                  </If>

                  <View style={{ gap: 4 }}>
                    <Text style={{ fontSize: 12, color: colors.muted }}>角色行为指令正文（Markdown）</Text>
                    <Field
                      testID="management-role-body"
                      value={d().body}
                      placeholder="写清该角色的工作方法、数据来源、汇报格式与边界…"
                      multiline
                      numberOfLines={8}
                      submitBehavior="newline"
                      onChange={(v) => patchDraft({ body: v })}
                    />
                  </View>
                </View>
              </Card>

              <View style={{ flexDirection: "row", gap: 8 }}>
                <Button label="保存角色" testID="management-save" variant="primary" disabled={!canChange()} onPress={save} />
                <Button
                  label="放弃草稿"
                  variant="secondary"
                  disabled={busy()}
                  onPress={() => {
                    editor.set(null);
                    void reload();
                  }}
                />
              </View>
            </View>
          )}
        </If>
      </View>
    </Scroll>
  );
}
