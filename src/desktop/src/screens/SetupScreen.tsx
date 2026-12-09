import { Scroll, signal, Text, View } from "nsh";
import { PipaPlatform } from "pipa-native";
import {
  backgroundStatus,
  connError,
  initializeApp,
  lastVaultHint,
  launchAtLoginState,
  selectVault,
} from "../client/store";
import {
  Appear,
  Badge,
  Button,
  Card,
  colors,
  Field,
  isTerminal,
  Logo,
  Row,
  scrollbarTheme,
  Status,
  tints,
  toast,
  Well,
} from "../ui";

export function SetupScreen() {
  const pathInput = signal(lastVaultHint() ?? backgroundStatus()?.daemonVault ?? "");
  const busy = signal(false);
  const error = signal<string | null>(null);

  const pickFolder = async () => {
    try {
      const picked = await PipaPlatform.pickVaultFolder(pathInput() || null);
      if (picked) {
        pathInput.set(picked);
        error.set(null);
      }
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    }
  };

  const submit = async () => {
    const dir = pathInput().trim();
    if (!dir) {
      error.set("请先选择或输入一个 Vault 目录路径");
      return;
    }
    busy.set(true);
    error.set(null);
    try {
      await selectVault(dir);
      void toast({ kind: "success", title: "Vault 已连接", description: dir });
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const bg = () => backgroundStatus();

  return (
    <Scroll style={{ flex: 1, backgroundColor: colors.background }} scrollbar={scrollbarTheme}>
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 36 }}>
        <View style={{ width: "100%", maxWidth: 560, gap: 20 }}>
          <Appear index={0}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
              <Logo size={42} />
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={{ fontSize: 22, fontWeight: "700", color: colors.text }}>欢迎使用 pipa</Text>
                <Text style={{ fontSize: 13, color: colors.muted }}>
                  选择或输入你的任务笔记 Vault 目录，连接本机后台服务并接管日常任务与定时日程。
                </Text>
              </View>
            </View>
          </Appear>

          <Appear index={1}>
            <Card title="1. 选择 Vault 目录" subtitle="支持已有 Vault 或空白目录（首次启动将自动补全 90-Meta 骨架）">
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <View style={{ flex: 1 }}>
                  <Field
                    testID="setup-vault-input"
                    value={pathInput()}
                    placeholder="/Users/.../my-pipa-vault"
                    accessibilityLabel="Vault 目录路径"
                    invalid={!!error()}
                    onChange={(v) => {
                      pathInput.set(v);
                      error.set(null);
                    }}
                    onSubmit={() => void submit()}
                  />
                </View>
                <If when={!isTerminal}>
                  <Button
                    testID="setup-pick-folder-btn"
                    label="浏览文件夹"
                    icon="folder"
                    variant="secondary"
                    onPress={() => void pickFolder()}
                  />
                </If>
              </View>

              <If when={error() ?? connError()}>
                <Well
                  padding={10}
                  style={{ backgroundColor: tints.danger, borderColor: colors.danger }}
                >
                  <Text style={{ fontSize: 12, color: colors.danger }}>{error() ?? connError()}</Text>
                </Well>
              </If>

              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                <Button
                  testID="setup-reconnect-btn"
                  label="重连后台"
                  icon="refresh"
                  variant="secondary"
                  onPress={() => void initializeApp({ autoLaunchDaemon: true })}
                />
                <Button
                  testID="setup-connect-btn"
                  label="连接并进入工作台"
                  icon="check"
                  variant="primary"
                  busy={busy()}
                  onPress={() => void submit()}
                />
              </View>
            </Card>
          </Appear>

          <Appear index={2}>
            <Card title="2. 本机后台服务与权限状态">
              <Row first>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ fontSize: 13, color: colors.text }}>后台 Daemon 连通状态</Text>
                  <Text style={{ fontSize: 12, color: colors.muted, numberOfLines: 1 }}>
                    {bg()?.socketPath ?? "默认本机私有 Unix Socket"}
                  </Text>
                </View>
                <Status
                  label={bg()?.daemonRunning ? `运行中 (PID ${bg()?.daemonPid ?? "-"})` : "将在连接时自动启动"}
                  tone={bg()?.daemonRunning ? "up" : "info"}
                />
              </Row>
              <Row>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ fontSize: 13, color: colors.text }}>运行模式</Text>
                  <Text style={{ fontSize: 12, color: colors.muted }}>
                    {bg()?.packaged ? "已打包 macOS 应用" : "本地仓库开发模式"}
                  </Text>
                </View>
                <Badge label={bg()?.packaged ? "App Bundle" : "Dev Mode"} tone="neutral" />
              </Row>
              <If when={!isTerminal}>
                <Row>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={{ fontSize: 13, color: colors.text }}>登录时打开 pipa App</Text>
                    <Text style={{ fontSize: 12, color: colors.muted }}>
                      关闭窗口不影响后台；可在「设置」中选择登录时打开 App，不会单独注册后台服务。
                    </Text>
                  </View>
                  <Status
                    label={launchAtLoginState() ? "已允许" : "未启用"}
                    tone={launchAtLoginState() ? "up" : "neutral"}
                  />
                </Row>
              </If>
            </Card>
          </Appear>
        </View>
      </View>
    </Scroll>
  );
}
