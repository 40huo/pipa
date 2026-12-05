import { mount } from "nsh";
import { PipaDesktopShell } from "./AppShell";
import { FakeTransport } from "./client/transport";

mount(() => <PipaDesktopShell transport={new FakeTransport({ initialSetup: false })} autoLaunchDaemon={false} />);
