// 无头测试入口（供 nsh test 挂载确定性夹具，零真实网络依赖）
import { mount } from "nsh";
import { InMemoryFixtureTransport } from "./client/transport";
import { PipaV2Shell } from "./Shell";

mount(() => <PipaV2Shell transport={new InMemoryFixtureTransport()} />);
