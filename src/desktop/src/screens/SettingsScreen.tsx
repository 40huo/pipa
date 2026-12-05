import { Notifications, Scroll, signal, Text, View } from "nsh";
import { PipaPlatform } from "pipa-native";
import {
  appearance,
  type AppearancePref,
  backgroundStatus,
  confirmStopBackgroundDaemon,
  connStatus,
  daemonStatus,
  DEFAULT_ROUTER_NAME,
  initializeApp,
  launchAtLoginState,
  modelsInfo,
  refreshBackgroundInfo,
  routerName,
  selectVault,
  setAppearance,
  setRouterName,
  snapshot,
  stoppingBackground,
  toggleLaunchAtLogin,
} from "../client/store";
import {
  Badge,
  Button,
  Card,
  colors,
  Field,
  Row,
  scrollbarTheme,
  Segmented,
  Status,
  toast,
  Toggle,
  Well,
} from "../ui";

import { WebhookSettings } from "./WebhookSettings";

const THEME_OPTIONS: { value: AppearancePref; label: string }[] = [
  { value: "system", label: "跟随系统" },
  { value: "dark", label: "深色石墨" },
  { value: "light", label: "浅色纸白" },
];

export function SettingsScreen() {
  const notifPerm = signal<string>("default");
  const busy = signal(false);

  const loadNotifPerm = async () => {
    try {
      notifPerm.set(await Notifications.permission());
    } catch {
      notifPerm.set("unavailable");
    }
  };
  void loadNotifPerm();

  const switchVaultFolder = async () => {
    const picked = await PipaPlatform.pickVaultFolder(snapshot()?.vault ?? null);
    if (!picked) return;
    busy.set(true);
    try {
      await selectVault(picked);
      void toast({ kind: "success", title: "已切换 Vault", description: picked });
    } catch (err) {
      void toast({ kind: "error", title: "切换失败", description: err instanceof Error ? err.message : String(err) });
    } finally {
      busy.set(false);
    }
  };

  const reconnectDaemon = async () => {
    busy.set(true);
    try {
      await initializeApp({ autoLaunchDaemon: true });
      refreshBackgroundInfo();
      void toast({ kind: "success", title: "已重新连接后台服务" });
    } catch (err) {
      void toast({ kind: "error", title: "连接失败", description: err instanceof Error ? err.message : String(err) });
    } finally {
      busy.set(false);
    }
  };

  const sendTestNotification = async () => {
    const perm = await Notifications.requestPermission().catch(() => "denied" as const);
    notifPerm.set(perm);
    const shown = await Notifications.show({
      id: `test-${Date.now()}`,
      title: "pipa 测试通知",
      body: "如果未签名或被系统拦截，会同时以应用内提示卡片兜底展示。",
    }).catch(() => false);
    if (!shown) {
      void toast({
        kind: "info",
        title: "系统通知未授予或当前为未签名构建",
        description: `当前权限状态：${perm}`,
      });
    }
  };

  const bg = () => backgroundStatus();
  const vault = () => snapshot()?.vault ?? daemonStatus()?.vault ?? "";

  return (
    <Scroll style={{ flex: 1, backgroundColor: colors.background }} scrollbar={scrollbarTheme}>
      <View style={{ padding: 24, gap: 18, maxWidth: 820 }}>
        <Card title="Vault 与工作区" subtitle="所有任务笔记、日程与连接器定义均保存在本地 Vault 目录中">
          <Row first>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: 13, fontWeight: "500", color: colors.text }}>当前 Vault 路径</Text>
              <Text style={{ fontSize: 12, color: colors.muted, numberOfLines: 1 }}>{vault() || "未绑定"}</Text>
            </View>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button
                label="在 Finder 中显示"
                icon="folder"
                variant="secondary"
                size="small"
                disabled={!vault()}
                onPress={() => {
                  if (vault()) void PipaPlatform.revealInFinder(vault());
                }}
              />
              <Button
                testID="settings-switch-vault-btn"
                label="切换 Vault"
                variant="secondary"
                size="small"
                busy={busy()}
                onPress={() => void switchVaultFolder()}
              />
            </View>
          </Row>
        </Card>

        <Card
          title="后台服务与生命周期边界"
          subtitle="后台守护进程与桌面界面窗口相互独立，通过当前用户的私有 Unix Domain Socket 通信"
          right={
            <Status
              label={connStatus() === "connected" ? `运行中 (PID ${daemonStatus()?.pid ?? "-"})` : "未连接"}
              tone={connStatus() === "connected" ? "up" : "warn"}
            />
          }
        >
          <Well padding={12} gap={4}>
            <Text style={{ fontSize: 12.5, color: colors.text }}>
              • 关闭窗口（Cmd+W / 红点）：仅隐藏主窗口，托盘、通知与后台日程继续运行。
            </Text>
            <Text style={{ fontSize: 12.5, color: colors.text }}>
              • 退出前台（Cmd+Q）：后台日程继续运行，但菜单栏入口与 App 系统通知停止。重新打开 App 可查看待决。
            </Text>
            <Text style={{ fontSize: 12.5, color: colors.text }}>
              • 停止后台服务：关闭本地 `pipa daemon` 并释放 Vault 独占锁，所有定时日程暂停。
            </Text>
          </Well>

          <Row first>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: 13, color: colors.text }}>Socket 端点</Text>
              <Text style={{ fontSize: 12, color: colors.muted, fontFamily: "monospace", numberOfLines: 1 }}>
                {daemonStatus()?.socketPath ?? bg()?.socketPath ?? "-"}
              </Text>
            </View>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button
                label="重连 / 启动后台"
                icon="refresh"
                variant="secondary"
                size="small"
                busy={busy()}
                onPress={() => void reconnectDaemon()}
              />
              <Button
                testID="settings-stop-daemon-btn"
                label="停止后台服务"
                icon="stop"
                variant="danger"
                size="small"
                busy={stoppingBackground()}
                disabled={connStatus() !== "connected"}
                onPress={() => void confirmStopBackgroundDaemon()}
              />
            </View>
          </Row>

          <Row>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: 13, color: colors.text }}>登录时打开 pipa App</Text>
              <Text style={{ fontSize: 12, color: colors.muted }}>
                此开关启动前台 App，由 App 连接或拉起后台；不会单独注册后台服务。授权以系统「通用 → 登录项」为准。
              </Text>
            </View>
            <Toggle
              testID="settings-launch-login-toggle"
              value={launchAtLoginState()}
              label="登录时打开 pipa App"
              onChange={(v) => void toggleLaunchAtLogin(v)}
            />
          </Row>
        </Card>

        <If when={modelsInfo()?.models.length === 0}>
          <Card title="尚无可用模型" subtitle="安装 pipa CLI 后，在终端运行 pipa 并输入 /login 配置模型凭据；完成后回到本页重连。" />
        </If>

        <WebhookSettings />

        <Card title="对话、通知与外观" subtitle="自定义 Router 称呼、系统高优先级通知与桌面外观">
          <Row first>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: 13, color: colors.text }}>Router 名称</Text>
              <Text style={{ fontSize: 12, color: colors.muted }}>
                显示在对话回复头部与输入框提示中，留空使用默认名称（{DEFAULT_ROUTER_NAME}）
              </Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Field
                testID="settings-router-name-input"
                value={routerName()}
                placeholder={DEFAULT_ROUTER_NAME}
                accessibilityLabel="自定义 Router 名称"
                style={{ width: 200 }}
                onChange={(v) => setRouterName(v)}
              />
              <If when={!!routerName().trim()}>
                <Button
                  testID="settings-router-name-reset"
                  label="恢复默认"
                  variant="secondary"
                  size="small"
                  onPress={() => setRouterName("")}
                />
              </If>
            </View>
          </Row>
          <Row>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: 13, color: colors.text }}>系统通知权限</Text>
              <Text style={{ fontSize: 12, color: colors.muted }}>当前状态：{notifPerm()}</Text>
            </View>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Badge label={notifPerm()} tone={notifPerm() === "granted" ? "up" : "neutral"} />
              <Button label="发送测试通知" icon="bell" variant="secondary" size="small" onPress={() => void sendTestNotification()} />
            </View>
          </Row>
          <Row>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: 13, color: colors.text }}>外观主题</Text>
              <Text style={{ fontSize: 12, color: colors.muted }}>支持深色石墨、浅色纸白或跟随 macOS 外观切换</Text>
            </View>
            <Segmented
              testID="settings-theme-segmented"
              options={THEME_OPTIONS}
              value={appearance()}
              size="small"
              onChange={(pref) => setAppearance(pref)}
            />
          </Row>
        </Card>
      </View>
    </Scroll>
  );
}
