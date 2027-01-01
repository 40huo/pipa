// 兼容旧记录缺失或无效的 JSON 字段。回退值由各列的读取方指定，不修改历史数据。
export function parseStoredJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function parseStoredStrings(raw: string): string[] {
  const value = parseStoredJson<unknown>(raw, []);
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
