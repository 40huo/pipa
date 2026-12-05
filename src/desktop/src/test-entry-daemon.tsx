import { host, mount, Text, View } from "nsh";
import { PipaDesktopShell } from "./AppShell";
import { daemonStatus, loadTaskDetail, selectedTaskId } from "./client/store";
import { RealTransport } from "./client/transport";
import { Button } from "./ui";

const fixture = host.params as { desktopSocket: string; daemonSocket: string; nextVault: string };
const transport = new RealTransport(fixture.desktopSocket);

async function switchFromOtherClient() {
  const other = new RealTransport(fixture.daemonSocket);
  try {
    await other.connect({ autoLaunchDaemon: false });
    await other.vaultSelect(fixture.nextVault);
  } finally {
    other.disconnect();
  }
}

mount(() => (
  <View style={{ flex: 1 }}>
    <View style={{ flexDirection: "row", gap: 8 }}>
      <Text>{`后台 PID ${daemonStatus()?.pid ?? "…"}`}</Text>
      <Button testID="fixture-reread-task" label="重读当前任务" onPress={() => {
        const id = selectedTaskId();
        if (id) void loadTaskDetail(id);
      }} />
      <Button testID="fixture-switch-vault" label="从另一客户端切换 Vault" onPress={() => void switchFromOtherClient()} />
    </View>
    <PipaDesktopShell transport={transport} autoLaunchDaemon={false} />
  </View>
));
