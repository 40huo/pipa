// TanStack Router 全站路由表（SPA 模式，全路径深链接刷新由 Hono 回退 index.html）
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  redirect,
} from "@tanstack/react-router";
import { AppShell } from "./components/AppShell.tsx";
import { ToastProvider } from "./components/ui/toast";
import { TooltipProvider } from "./components/ui/tooltip";
import { queryClient } from "./lib/query.ts";
import { WsProvider } from "./lib/ws-context.tsx";
import { ChatPage } from "./pages/ChatPage.tsx";
import { DocsPage } from "./pages/DocsPage.tsx";
import { InboxPage } from "./pages/InboxPage.tsx";
import { ProjectDetailLayout, ProjectOverviewView } from "./pages/ProjectDetailPage.tsx";
import { ProjectsPage } from "./pages/ProjectsPage.tsx";
import { StudioPage, type StudioTab } from "./pages/StudioPage.tsx";
import { TaskDetailPage } from "./pages/TaskDetailPage.tsx";
import { TasksPage } from "./pages/TasksPage.tsx";

const rootRoute = createRootRoute({
  component: () => (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delay={300}>
        <ToastProvider position="bottom-right">
          <WsProvider>
            <AppShell>
              <Outlet />
            </AppShell>
          </WsProvider>
        </ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>
  ),
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  beforeLoad: () => {
    throw redirect({ to: "/chat" });
  },
});

const chatIndexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/chat",
  validateSearch: (search: Record<string, unknown>): { draft?: string } => ({
    ...(typeof search.draft === "string" ? { draft: search.draft } : {}),
  }),
  component: function ChatIndexRoute() {
    const { draft } = chatIndexRoute.useSearch();
    return <ChatPage initialDraft={draft} />;
  },
});

const chatThreadRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/chat/$threadId",
  component: function ChatThreadRoute() {
    const { threadId } = chatThreadRoute.useParams();
    return <ChatPage activeThreadId={threadId} />;
  },
});

const inboxRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/inbox",
  validateSearch: (
    search: Record<string, unknown>,
  ): { view?: "plan" | "decisions"; item?: string; plan?: string; collectors?: string } => ({
    ...(search.view === "decisions" || search.view === "plan" ? { view: search.view } : {}),
    ...(typeof search.item === "string" ? { item: search.item } : {}),
    ...(typeof search.plan === "string" ? { plan: search.plan } : {}),
    ...(typeof search.collectors === "string" ? { collectors: search.collectors } : {}),
  }),
  component: function InboxRoute() {
    const search = inboxRoute.useSearch();
    return (
      <InboxPage
        view={search.view ?? "plan"}
        initialItemId={search.item}
        initialPlanId={search.plan}
        initialCollectorsOpen={search.collectors === "1"}
      />
    );
  },
});

const nowRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/now",
  beforeLoad: () => {
    throw redirect({ to: "/inbox", search: { view: "decisions" } });
  },
});

const projectsIndexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/projects",
  component: () => <ProjectsPage />,
});

const projectDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/projects/$projectId",
  component: function ProjectLayoutRoute() {
    const { projectId } = projectDetailRoute.useParams();
    return <ProjectDetailLayout projectId={projectId} />;
  },
});

const projectDetailIndexRoute = createRoute({
  getParentRoute: () => projectDetailRoute,
  path: "/",
  beforeLoad: ({ params }) => {
    throw redirect({
      to: "/projects/$projectId/overview",
      params: { projectId: params.projectId },
    });
  },
});

const projectOverviewRoute = createRoute({
  getParentRoute: () => projectDetailRoute,
  path: "overview",
  component: function ProjectOverviewRoute() {
    const { projectId } = projectOverviewRoute.useParams();
    return <ProjectOverviewView projectId={projectId} />;
  },
});

const projectChatIndexRoute = createRoute({
  getParentRoute: () => projectDetailRoute,
  path: "chat",
  component: function ProjectChatRoute() {
    const { projectId } = projectChatIndexRoute.useParams();
    return <ChatPage lockedProjectId={projectId} />;
  },
});

const projectChatThreadRoute = createRoute({
  getParentRoute: () => projectDetailRoute,
  path: "chat/$threadId",
  component: function ProjectChatThreadRoute() {
    const { projectId, threadId } = projectChatThreadRoute.useParams();
    return <ChatPage lockedProjectId={projectId} activeThreadId={threadId} />;
  },
});

const projectTasksRoute = createRoute({
  getParentRoute: () => projectDetailRoute,
  path: "tasks",
  component: function ProjectTasksRoute() {
    const { projectId } = projectTasksRoute.useParams();
    return <TasksPage lockedProjectId={projectId} />;
  },
});

const projectDocsRoute = createRoute({
  getParentRoute: () => projectDetailRoute,
  path: "docs",
  validateSearch: (search: Record<string, unknown>): { uri?: string } => ({
    ...(typeof search.uri === "string" ? { uri: search.uri } : {}),
  }),
  component: function ProjectDocsRoute() {
    const { projectId } = projectDocsRoute.useParams();
    const { uri } = projectDocsRoute.useSearch();
    return <DocsPage lockedProjectId={projectId} initialUri={uri} />;
  },
});

const tasksIndexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tasks",
  component: () => <TasksPage />,
});

const taskDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tasks/$taskId",
  validateSearch: (search: Record<string, unknown>): { runId?: string } => ({
    ...(typeof search.runId === "string" ? { runId: search.runId } : {}),
  }),
  component: function TaskDetailRoute() {
    const { taskId } = taskDetailRoute.useParams();
    const { runId } = taskDetailRoute.useSearch();
    return <TaskDetailPage taskId={taskId} highlightRunId={runId} />;
  },
});

const docsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/docs",
  validateSearch: (
    search: Record<string, unknown>,
  ): { uri?: string; mode?: "edit" | "raw"; panel?: "comments" | "history" | "rules" } => ({
    ...(typeof search.uri === "string" ? { uri: search.uri } : {}),
    ...(search.mode === "raw" || search.mode === "edit"
      ? { mode: search.mode as "edit" | "raw" }
      : {}),
    ...(search.panel === "comments" || search.panel === "history" || search.panel === "rules"
      ? { panel: search.panel as "comments" | "history" | "rules" }
      : {}),
  }),
  component: function DocsRoute() {
    const { uri, mode, panel } = docsRoute.useSearch();
    return <DocsPage initialUri={uri} initialMode={mode} initialPanel={panel} />;
  },
});

const studioIndexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/studio",
  validateSearch: (search: Record<string, unknown>) => ({
    ...(search.tab === "models" ? { tab: "models" as const } : {}),
  }),
  beforeLoad: ({ search }) => {
    throw redirect({ to: "/studio/$tab", params: { tab: search.tab ?? "agents" } });
  },
});

const studioTabRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/studio/$tab",
  beforeLoad: ({ params }) => {
    if (params.tab === "projects") {
      throw redirect({ to: "/projects" });
    }
    if (params.tab === "cadences" || params.tab === "automation") {
      throw redirect({ to: "/studio/$tab", params: { tab: "automations" } });
    }
    if (params.tab === "roles") {
      throw redirect({ to: "/studio/$tab", params: { tab: "agents" } });
    }
  },
  component: function StudioTabRoute() {
    const { tab } = studioTabRoute.useParams();
    const validTabs: StudioTab[] = ["agents", "automations", "models", "integrations", "system"];
    const resolved: StudioTab = validTabs.includes(tab as StudioTab)
      ? (tab as StudioTab)
      : "agents";
    return <StudioPage activeTab={resolved} />;
  },
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  chatIndexRoute,
  chatThreadRoute,
  inboxRoute,
  nowRoute,
  projectsIndexRoute,
  projectDetailRoute.addChildren([
    projectDetailIndexRoute,
    projectOverviewRoute,
    projectChatIndexRoute,
    projectChatThreadRoute,
    projectTasksRoute,
    projectDocsRoute,
  ]),
  tasksIndexRoute,
  taskDetailRoute,
  docsRoute,
  studioIndexRoute,
  studioTabRoute,
]);

export const router = createRouter({
  routeTree,
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
