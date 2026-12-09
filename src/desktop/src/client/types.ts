// 桌面端只转出共享契约，不维护第二份 DTO。
export type * from "../../../contract.ts";
export { STATUSES, STATUS_LABEL } from "../../../contract.ts";
export type { Notification as NotificationPayload } from "../../../contract.ts";
export type { ProtocolError, ServerFrame, ProtocolMethod } from "../../../daemon/protocol.ts";
export { formatProtocolMismatchMessage, parseServerProtocolVersion, PROTOCOL_VERSION } from "../../../daemon/protocol.ts";
export type TaskStatus = (typeof import("../../../contract.ts").STATUSES)[number];
