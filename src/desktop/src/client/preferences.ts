import { batch, computed, setColorScheme, signal, Storage } from "nsh";
import type { WindowPlacement } from "nsh/desktop";

export type AppearancePref = "system" | "light" | "dark";

export const DEFAULT_ROUTER_NAME = "pipa Router";

const KEY_APPEARANCE = "pipa.appearance";
const KEY_SIDEBAR = "pipa.sidebarOpen";
const KEY_PLACEMENT = "pipa.windowPlacement";
const KEY_CHAT_DRAFT = "pipa.draft.chat";
const KEY_LAST_VAULT = "pipa.lastVault";
const KEY_ROUTER_NAME = "pipa.routerName";
const KEY_DECISION_DRAFT_PREFIX = "pipa.draft.decision.";

async function readStored<T>(key: string, fallback: T): Promise<T> {
  try {
    const raw = await Storage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeStored(key: string, value: unknown): void {
  try {
    void Storage.setItem(key, JSON.stringify(value)).catch(() => {
      // 存储配额或测试沙盒不可写时不影响主流程。
    });
  } catch {
    // 忽略非桌面或受限环境异常。
  }
}

/** 应用外观与草稿独立于工作区连接生命周期。 */
export function createPreferences() {
  const sidebarOpen = signal<boolean>(true);
  const appearance = signal<AppearancePref>("system");
  const savedPlacement = signal<WindowPlacement | null>(null);
  const lastVaultHint = signal<string | null>(null);
  const chatDraft = signal<string>("");
  const routerName = signal<string>("");

  const routerDisplayName = computed(() => routerName().trim() || DEFAULT_ROUTER_NAME);

  function setAppearance(next: AppearancePref) {
    appearance.set(next);
    setColorScheme(next);
    writeStored(KEY_APPEARANCE, next);
  }

  function toggleSidebar() {
    const next = !sidebarOpen();
    sidebarOpen.set(next);
    writeStored(KEY_SIDEBAR, next);
  }

  function setChatDraft(value: string) {
    chatDraft.set(value);
    writeStored(KEY_CHAT_DRAFT, value);
  }

  function setRouterName(value: string) {
    const clamped = value.slice(0, 32);
    routerName.set(clamped);
    writeStored(KEY_ROUTER_NAME, clamped);
  }

  async function loadDecisionDraft(id: string): Promise<string> {
    return readStored<string>(`${KEY_DECISION_DRAFT_PREFIX}${id}`, "");
  }

  function saveDecisionDraft(id: string, text: string): void {
    writeStored(`${KEY_DECISION_DRAFT_PREFIX}${id}`, text);
  }

  function saveWindowPlacement(p: WindowPlacement): void {
    savedPlacement.set(p);
    writeStored(KEY_PLACEMENT, p);
  }

  async function hydratePreferences(): Promise<void> {
    const [savedApp, savedSide, savedDraft, placement, vaultHint, savedRouterName] = await Promise.all([
      readStored<AppearancePref>(KEY_APPEARANCE, "system"),
      readStored<boolean>(KEY_SIDEBAR, true),
      readStored<string>(KEY_CHAT_DRAFT, ""),
      readStored<WindowPlacement | null>(KEY_PLACEMENT, null),
      readStored<string | null>(KEY_LAST_VAULT, null),
      readStored<string>(KEY_ROUTER_NAME, ""),
    ]);
    batch(() => {
      appearance.set(savedApp);
      sidebarOpen.set(savedSide);
      if (!chatDraft()) chatDraft.set(savedDraft);
      savedPlacement.set(placement);
      lastVaultHint.set(vaultHint);
      if (!routerName() && savedRouterName) routerName.set(savedRouterName.slice(0, 32));
    });
    setColorScheme(savedApp);
  }

  function rememberVault(vault: string) {
    lastVaultHint.set(vault);
    writeStored(KEY_LAST_VAULT, vault);
  }
  return { sidebarOpen, appearance, savedPlacement, lastVaultHint, chatDraft, routerName, routerDisplayName, setAppearance, toggleSidebar, setChatDraft, setRouterName, loadDecisionDraft, saveDecisionDraft, saveWindowPlacement, hydratePreferences, rememberVault };
}
