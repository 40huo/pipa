import { Link } from "@tanstack/react-router";
import {
  KeyRound,
  Menu,
  Plus,
  Search,
} from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils.ts";
import { Button } from "@/components/ui/button.tsx";
import {
  Command,
  CommandDialog,
  CommandDialogPopup,
  CommandEmpty,
  CommandFooter,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPanel,
  CommandSeparator,
} from "@/components/ui/command.tsx";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog.tsx";
import { Field, FieldLabel } from "@/components/ui/field.tsx";
import { Kbd } from "@/components/ui/kbd.tsx";
import { Sheet, SheetPopup } from "@/components/ui/sheet.tsx";
import { qk } from "../lib/query.ts";
import { setStoredToken } from "../lib/rpc.ts";
import { CreateProjectDialog } from "./CreateProjectDialog.tsx";
import { CreateTaskDialog } from "./CreateTaskDialog.tsx";
import { OnboardingDialog } from "./OnboardingDialog.tsx";
import { SecretInput } from "./SecretInput.tsx";
import { useAppShell } from "./useAppShell.tsx";
import { AppSidebar } from "./AppSidebar.tsx";

interface AppShellProps {
  children: ReactNode;
}

export function AppShell({ children }: AppShellProps) {
  const {
    navigate, qc, mobileNavItems, collapsed, mobileMenuOpen, setMobileMenuOpen, commandOpen,
    setCommandOpen, commandQuery, setCommandQuery, newProjectOpen, setNewProjectOpen, newTaskOpen,
    setNewTaskOpen, authOpen, setAuthOpen, tokenInput, setTokenInput, onboardingOpen,
    setOnboardingOpen, authNeeded, projects, roles, commandGroups, handleCommandSelect,
    sidebar,
  } = useAppShell();

  return (
    <div className="flex h-[100dvh] w-full overflow-hidden bg-background text-foreground">
      {/* 桌面可折叠 Sidebar：216px 展开 / 52px Rail */}
      <aside
        className={cn(
          "hidden shrink-0 border-r border-sidebar-border transition-[width] duration-150 md:block",
          collapsed ? "w-[52px]" : "w-[216px]",
        )}
      >
        <AppSidebar {...sidebar} isRail={collapsed} />
      </aside>

      {/* 主内容区域 */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* 移动端精简 44px 顶栏 */}
        <header className="flex h-11 shrink-0 items-center justify-between border-b border-border bg-sidebar px-3 md:hidden">
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="打开菜单"
              onClick={() => setMobileMenuOpen(true)}
            >
              <Menu />
            </Button>
            <span className="text-sm font-semibold tracking-tight">PiPa</span>
          </div>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="搜索命令"
              onClick={() => setCommandOpen(true)}
            >
              <Search />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="新建任务"
              onClick={() => setNewTaskOpen(true)}
            >
              <Plus />
            </Button>
          </div>
        </header>

        {/* 路由出口 */}
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {authNeeded ? (
            <div className="flex h-full items-center justify-center p-6">
              <div className="flex max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-card p-6 text-center">
                <KeyRound className="size-6 text-warning-foreground" />
                <h2 className="text-base font-semibold">需要访问令牌</h2>
                <p className="text-sm text-muted-foreground">
                  当前服务端已启用主密钥鉴权，请输入令牌以继续访问 PiPa 工作台。
                </p>
                <Button variant="default" onClick={() => setAuthOpen(true)}>
                  输入访问令牌
                </Button>
              </div>
            </div>
          ) : (
            children
          )}
        </main>

        {/* 移动端底部 5 项 Tab 栏 */}
        <nav
          aria-label="移动端主导航"
          className="grid h-13 shrink-0 grid-cols-5 border-t border-border bg-sidebar md:hidden"
        >
          {mobileNavItems.map((tab) => {
            const IconComp = tab.icon;
            return (
              <Link
                key={tab.to}
                to={tab.to}
                className={cn(
                  "relative flex flex-col items-center justify-center gap-0.5 text-[11px] no-underline",
                  tab.active ? "font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                <IconComp className="size-4" strokeWidth={1.75} />
                <span>{tab.label}</span>
                {tab.badgeKind && tab.badgeKind !== "none" ? (
                  <span
                    className={cn(
                      "absolute top-1.5 right-[24%] size-1.5 rounded-full",
                      tab.badgeKind === "decision" ? "bg-destructive" : "bg-muted-foreground",
                    )}
                  />
                ) : null}
              </Link>
            );
          })}
        </nav>
      </div>

      {/* 移动端侧栏抽屉 */}
      <Sheet open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
        <SheetPopup side="left" showCloseButton={false} className="w-[248px] max-w-[82vw] p-0">
          <AppSidebar {...sidebar} isRail={false} inMobileDrawer />
        </SheetPopup>
      </Sheet>

      {/* ⌘K 全局命令面板（Coss CommandDialog） */}
      <CommandDialog open={commandOpen} onOpenChange={setCommandOpen}>
        <CommandDialogPopup>
          <Command value={commandQuery} onValueChange={setCommandQuery}>
            <CommandInput placeholder="搜索页面、项目、文档或操作…" />
            <CommandPanel>
              <CommandEmpty>没有找到匹配的结果</CommandEmpty>
              <CommandList>
                {commandGroups.map((group, gi) => (
                  <div key={group.name}>
                    {gi > 0 ? <CommandSeparator /> : null}
                    <CommandGroup>
                      <CommandGroupLabel>{group.name}</CommandGroupLabel>
                      {group.items.map((item) => (
                        <CommandItem
                          key={item.id}
                          value={item.label}
                          onClick={() => handleCommandSelect(item.id)}
                        >
                          <span className="text-muted-foreground">{item.icon}</span>
                          <span className="min-w-0 flex-1 truncate">{item.label}</span>
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  </div>
                ))}
              </CommandList>
            </CommandPanel>
            <CommandFooter>
              <div className="flex items-center gap-3">
                <span className="inline-flex items-center gap-1">
                  <Kbd>↑</Kbd>
                  <Kbd>↓</Kbd>
                  <span>选择</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <Kbd>↵</Kbd>
                  <span>打开</span>
                </span>
              </div>
              <span className="inline-flex items-center gap-1">
                <Kbd>Esc</Kbd>
                <span>关闭</span>
              </span>
            </CommandFooter>
          </Command>
        </CommandDialogPopup>
      </CommandDialog>

      {/* 访问令牌弹层 */}
      <Dialog open={authOpen} onOpenChange={setAuthOpen}>
        <DialogPopup className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>访问令牌</DialogTitle>
            <DialogDescription>
              仅保存在当前浏览器本地存储，用于请求 /rpc 与 /api/events。
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <form
              id="auth-token-form"
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                setStoredToken(tokenInput);
                setAuthOpen(false);
                void qc.invalidateQueries();
                window.location.reload();
              }}
            >
              <Field>
                <FieldLabel>Bearer Token</FieldLabel>
                <SecretInput
                  aria-label="Bearer Token"
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  placeholder="输入 PIPA_MASTER_SECRET"
                  showLabel="显示令牌"
                  hideLabel="隐藏令牌"
                />
              </Field>
            </form>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
            <Button type="submit" form="auth-token-form" variant="default">
              保存并重连
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {/* 全局快捷新建项目与任务 */}
      <CreateProjectDialog
        open={newProjectOpen}
        onOpenChange={setNewProjectOpen}
        roles={roles}
        onCreated={(proj) => {
          void navigate({ to: "/projects/$projectId/overview", params: { projectId: proj.id } });
        }}
      />
      <CreateTaskDialog
        open={newTaskOpen}
        onOpenChange={setNewTaskOpen}
        projects={projects}
        roles={roles}
        onCreated={(task) => {
          void navigate({ to: "/tasks/$taskId", params: { taskId: task.id } });
        }}
      />
      <OnboardingDialog
        open={onboardingOpen}
        roles={roles}
        onClose={() => setOnboardingOpen(false)}
        onModelSaved={() => {
          void qc.invalidateQueries({ queryKey: qk.llm() });
          void qc.invalidateQueries({ queryKey: qk.conciergeStatus() });
        }}
        onCompleted={(opts) => {
          if (opts?.openChat) {
            void navigate({ to: "/chat", search: opts.draft ? { draft: opts.draft } : {} });
          }
        }}
      />
    </div>
  );
}
