import { useQuery } from "@tanstack/react-query";
import { type PluginScreenProps, useRpc, useSubscription } from "@getpaseo/plugin/client";
import {
  HtmlFrame,
  type HtmlFrameHandle,
  Loading,
  SettingsAction,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  dshWorkbenchCall,
  dshWorkbenchDebug,
  dshWorkbenchInfo,
  frameMessage,
  workbenchChannel,
  workbenchPreferences,
} from "../shared/dsh-workbench.js";
import { workbenchHtml } from "./generated/dsh-workbench.gen.js";
import { useLabels } from "./labels.js";
import { NativeWorkflowScreen } from "./native-workflow-screen.js";
import { WorkflowAction } from "./workflow-action.js";
import {
  WorkflowContextSelect,
  WorkflowPickerStyle,
  type WorkflowPickerOption,
} from "./workflow-context-select.js";
import { RoutingWorkers } from "./routing-worker.js";

type ThemeColors = PluginScreenProps["theme"]["colors"];
type Language = "zh" | "en";
type DebugInput = Parameters<
  typeof useSubscription<typeof dshWorkbenchDebug.input, typeof dshWorkbenchDebug.event>
>[1];
type DebugRequest = DebugInput & { id: number };
type Post = (type: string, data?: object) => void;

const screen = { flex: 1, minHeight: 0 } as const;
const toolbar = {
  paddingHorizontal: 12,
  paddingVertical: 6,
  borderBottomWidth: 1,
  flexDirection: "row",
  alignItems: "center",
  flexWrap: "wrap",
  columnGap: 14,
  rowGap: 6,
} as const;
const toolbarAction = { flexShrink: 0 } as const;
const workflowToolbarID = "workflow-context-toolbar";
interface ConversationOption {
  value: string;
  label: string;
}
const pageNotice = { padding: 16, gap: 8 } as const;

function DebugSubscription({
  request,
  post,
  remove,
}: {
  request: DebugRequest;
  post: Post;
  remove(id: number): void;
}) {
  const { id, endpoint, args } = request;
  const state = useSubscription(dshWorkbenchDebug, { endpoint, args }, (event) => {
    if ("line" in event) post("line", { id, line: event.line });
    else {
      post("error", { id, ...event });
      remove(id);
    }
  });
  useEffect(() => {
    if (state.status === "closed") {
      post("result", { id, value: null });
      remove(id);
    } else if (state.status === "error") {
      post("error", { id, message: state.error.message });
      remove(id);
    }
  }, [state, id, post, remove]);
  return null;
}

function preferences(hostId: string) {
  const prefix = `@paseo:${hostId}:`;
  const initial: Record<string, string> = {};
  for (const key of workbenchPreferences) {
    try {
      const value = globalThis.localStorage?.getItem(prefix + key);
      if (value !== undefined && value !== null && value.length <= 256) initial[key] = value;
    } catch {
      // The workbench also runs when the browser disables local storage.
    }
  }
  return initial;
}

function savePreference(hostId: string, key: string, value: string | null) {
  try {
    const name = `@paseo:${hostId}:${key}`;
    if (value === null) globalThis.localStorage?.removeItem(name);
    else globalThis.localStorage?.setItem(name, value);
  } catch {
    // These are optional display preferences.
  }
}

function saveDownload(fileName: string, mediaType: string, content: string) {
  if (typeof document === "undefined") return;
  const href = URL.createObjectURL(new Blob([content], { type: mediaType }));
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = fileName.replace(/[\\/:*?"<>|]/g, "_");
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

interface DesktopBridge {
  invoke(command: "desktop_daemon_status"): Promise<unknown>;
  dialog: { open(options: { multiple: boolean; defaultPath?: string }): Promise<unknown> };
}

function desktopBridge() {
  const desktop: unknown = Reflect.get(globalThis, "paseoDesktop");
  if (!desktop || typeof desktop !== "object" || !("dialog" in desktop) || !("invoke" in desktop)) {
    return null;
  }
  const dialog = desktop.dialog;
  if (
    typeof desktop.invoke !== "function" ||
    !dialog ||
    typeof dialog !== "object" ||
    !("open" in dialog) ||
    typeof dialog.open !== "function"
  ) {
    return null;
  }
  return desktop as DesktopBridge;
}

async function localDesktopHost() {
  const status = await desktopBridge()?.invoke("desktop_daemon_status");
  return status &&
    typeof status === "object" &&
    "serverId" in status &&
    typeof status.serverId === "string"
    ? status.serverId
    : null;
}

function relativeWorkspacePath(filePath: string, workspacePath: string) {
  const clean = (path: string) => path.replaceAll("\\", "/").replace(/\/$/, "");
  const folder = clean(workspacePath);
  const file = clean(filePath);
  const windows = /^[a-zA-Z]:/.test(folder) || folder.startsWith("//");
  const matching = (value: string) => (windows ? value.toLowerCase() : value);
  if (!matching(file).startsWith(matching(folder + "/"))) return null;
  const relative = file.slice(folder.length + 1);
  return relative && !relative.split("/").some((part) => !part || part === "." || part === "..")
    ? relative
    : null;
}

async function pickFiles(workspacePath: string, outsideWorkspace: string) {
  const result = await desktopBridge()?.dialog.open({ multiple: true, defaultPath: workspacePath });
  const picked = Array.isArray(result) ? result : [];
  const paths = picked.flatMap((path) => {
    if (typeof path !== "string") return [];
    const relative = relativeWorkspacePath(path, workspacePath);
    return relative === null ? [] : [relative];
  });
  if (picked.length !== paths.length) throw new Error(outsideWorkspace);
  return paths;
}

function desktopFont() {
  if (typeof document === "undefined") return "";
  return getComputedStyle(document.documentElement).getPropertyValue("--paseo-ui-font").trim();
}

function readFrameMessage(message: unknown) {
  if (
    !message ||
    typeof message !== "object" ||
    !("channel" in message) ||
    message.channel !== workbenchChannel
  )
    return undefined;
  const parsed = frameMessage.safeParse(message);
  return parsed.success ? parsed.data : undefined;
}

function StudioFrame({
  hostId,
  colors,
  language,
  workspaceId,
  workspacePath,
  sessionId,
  canPickFiles,
  openAgent,
  refreshConversations,
  conversations,
  selectConversation,
}: {
  hostId: string;
  colors: ThemeColors;
  language: Language;
  workspaceId: string;
  workspacePath: string;
  sessionId: string;
  canPickFiles: boolean;
  openAgent?: (id: string) => void;
  refreshConversations(): void;
  conversations: ConversationOption[];
  selectConversation(id: string): void;
}) {
  const tr = useLabels();
  const frame = useRef<HtmlFrameHandle>(null);
  const [ready, setReady] = useState(false);
  const [debug, setDebug] = useState<DebugRequest[]>([]);
  const active = useRef(new Set<number>());
  const call = useRpc(dshWorkbenchCall);
  const post = useCallback<Post>((type, data) => {
    frame.current?.postMessage({ channel: workbenchChannel, type, ...data });
  }, []);
  const routing = useMemo(() => new RoutingWorkers(post), [post]);
  useEffect(() => () => routing.close(), [routing]);
  const remove = useCallback(
    (id: number) => setDebug((previous) => previous.filter((request) => request.id !== id)),
    [],
  );
  useEffect(() => {
    if (ready) post("init", { preferences: preferences(hostId) });
  }, [ready, hostId, post]);
  useEffect(() => {
    if (!ready) return;
    post("context", {
      language,
      sessionId,
      workspaceId,
      desktopPicker: canPickFiles,
      openAgent: Boolean(openAgent),
      conversations,
    });
  }, [ready, language, sessionId, workspaceId, canPickFiles, openAgent, conversations, post]);
  useEffect(() => {
    if (ready) post("theme", { colors, fontFamily: desktopFont() });
  }, [ready, colors, post]);
  useEffect(() => {
    if (!ready || typeof document === "undefined") return;
    let lastFont = desktopFont();
    const observer = new MutationObserver(() => {
      const fontFamily = desktopFont();
      if (fontFamily === lastFont) return;
      lastFont = fontFamily;
      post("theme", { fontFamily });
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
    return () => observer.disconnect();
  }, [ready, post]);
  useEffect(() => {
    const pending = active.current;
    return () => pending.clear();
  }, []);
  const onMessage = useCallback(
    (message: unknown) => {
      const data = readFrameMessage(message);
      if (!data) return;
      if (data.type === "route") return routing.route(data);
      if (data.type === "stopRoute") return routing.stop(data.workerId);
      switch (data.type) {
        case "ready":
          setReady(true);
          break;
        case "call": {
          const { id, endpoint, args } = data;
          if (active.current.has(id)) return;
          active.current.add(id);
          void call({ endpoint, args })
            .then((result) => {
              if (!active.current.delete(id)) return undefined;
              if (result.ok) {
                post("result", { id, value: result.value });
                if (endpoint === "createSession") refreshConversations();
                return undefined;
              }
              return post("error", { id, ...result });
            })
            .catch((error: unknown) => {
              if (active.current.delete(id))
                post("error", { id, message: String(error), transportKind: "connection" });
            });
          break;
        }
        case "stream":
          setDebug((previous) =>
            previous.some(({ id }) => id === data.id) ? previous : [...previous, data],
          );
          break;
        case "cancel":
          active.current.delete(data.id);
          remove(data.id);
          break;
        case "pick":
          if (data.endpoint !== "files" || !canPickFiles || !workspacePath) {
            post("result", { id: data.id, value: [] });
            break;
          }
          void pickFiles(workspacePath, tr("The selected files must be inside this workspace."))
            .then((value) => post("result", { id: data.id, value }))
            .catch((error: unknown) =>
              post("error", {
                id: data.id,
                message: error instanceof Error ? error.message : String(error),
              }),
            );
          break;
        case "selectConversation":
          selectConversation(data.agentId);
          break;
        case "openAgent":
          openAgent?.(data.agentId);
          break;
        case "download":
          saveDownload(data.fileName, data.mediaType, data.content);
          break;
        case "preference":
          savePreference(hostId, data.key, data.value);
          break;
      }
    },
    [
      call,
      canPickFiles,
      hostId,
      openAgent,
      post,
      refreshConversations,
      remove,
      routing,
      selectConversation,
      tr,
      workspacePath,
    ],
  );

  return (
    <View style={screen}>
      <HtmlFrame
        ref={frame}
        fill
        html={workbenchHtml}
        onMessage={onMessage}
        testID="paseo-workflow-studio"
      />
      {debug.map((request) => (
        <DebugSubscription key={request.id} request={request} post={post} remove={remove} />
      ))}
    </View>
  );
}

type WorkbenchInfo = Extract<ReturnType<typeof dshWorkbenchInfo.output.parse>, { ok: true }>;

function projectWorkspaceOptions(
  workspaces: WorkbenchInfo["workspaces"],
  active: WorkbenchInfo["workspaces"][number] | undefined,
): WorkflowPickerOption[] {
  const ordered = active
    ? [
        ...workspaces.filter((item) => item.projectId === active.projectId),
        ...workspaces.filter((item) => item.projectId !== active.projectId),
      ]
    : workspaces;
  const projectNames = new Map<string, Set<string>>();
  const workspaceNames = new Map<string, number>();
  for (const item of ordered) {
    const projects = projectNames.get(item.projectTitle) ?? new Set();
    projects.add(item.projectId);
    projectNames.set(item.projectTitle, projects);
    const key = JSON.stringify([item.projectId, item.title]);
    workspaceNames.set(key, (workspaceNames.get(key) ?? 0) + 1);
  }
  return ordered.map((item) => {
    const sameName = (workspaceNames.get(JSON.stringify([item.projectId, item.title])) ?? 0) > 1;
    const duplicateProjectName = (projectNames.get(item.projectTitle)?.size ?? 0) > 1;
    const display =
      item.projectTitle === item.title ? item.title : `${item.projectTitle} / ${item.title}`;
    return {
      value: item.id,
      label: item.title,
      display,
      detail: sameName ? item.directory : undefined,
      group: {
        id: item.projectId,
        label: item.projectTitle,
        detail: duplicateProjectName ? item.projectDirectory : undefined,
      },
    };
  });
}

function useWorkflowSelection(
  data: WorkbenchInfo | undefined,
  params: PluginScreenProps["params"],
) {
  const tr = useLabels();
  const [workspaceId, setWorkspaceId] = useState(params.workspaceId ?? "");
  const [sessionId, setSessionId] = useState(params.agentId ?? params.sessionId ?? "");
  const switchWorkspace = useCallback((value: string) => {
    setWorkspaceId(value);
    setSessionId("");
  }, []);
  const sessionWorkspace = data?.sessions.find((row) => row.id === sessionId)?.workspaceId;
  const workspace =
    data?.workspaces.find((row) => row.id === workspaceId) ??
    data?.workspaces.find((row) => row.id === sessionWorkspace) ??
    data?.workspaces[0];
  const workspaceOptions = useMemo(
    () => projectWorkspaceOptions(data?.workspaces ?? [], workspace),
    [data?.workspaces, workspace],
  );
  const conversations = useMemo(
    () =>
      (data?.sessions ?? [])
        .filter((session) => session.workspaceId === workspace?.id)
        .map(({ id, title }) => ({ value: id, label: title })),
    [data, workspace?.id],
  );
  const sessionOptions = useMemo(
    () => [{ value: "", label: tr("No conversation selected") }, ...conversations],
    [conversations, tr],
  );
  return {
    workspace,
    workspaceOptions,
    sessionOptions,
    conversations,
    selectedSession: sessionOptions.some(({ value }) => value === sessionId) ? sessionId : "",
    switchWorkspace,
    setSessionId,
  };
}

function BrowserWorkflowScreen({ host, theme, layout, navigation, params }: PluginScreenProps) {
  const tr = useLabels();
  const language: Language = tr("Workflows") === "工作流" ? "zh" : "en";
  const readInfo = useRpc(dshWorkbenchInfo);
  const { data, error, isPending, isFetching, refetch } = useQuery({
    queryKey: ["visual-workflow", "workbench", host.id],
    queryFn: async () => {
      const result = await readInfo({});
      if (!result.ok) throw new Error(result.message);
      return result;
    },
    refetchInterval: 10000,
    retry: false,
  });
  const desktopHost = useQuery({
    queryKey: ["visual-workflow", "desktop-daemon", host.id],
    queryFn: localDesktopHost,
    enabled: Boolean(desktopBridge()),
    staleTime: 30000,
  });
  const {
    workspace,
    workspaceOptions,
    sessionOptions,
    conversations,
    selectedSession,
    switchWorkspace,
    setSessionId,
  } = useWorkflowSelection(data, params);
  const openAgent = useCallback(
    (agentId: string) => navigation?.openAgent({ agentId, serverId: host.id }),
    [navigation, host.id],
  );
  const selectTeamConversation = useCallback(
    (id: string) => {
      if (conversations.some(({ value }) => value === id)) setSessionId(id);
    },
    [conversations, setSessionId],
  );
  const openActive = useCallback(() => {
    openAgent(selectedSession);
  }, [openAgent, selectedSession]);
  const refresh = useCallback(() => {
    void refetch();
  }, [refetch]);
  const { colors } = theme;
  const toolbarStyle = useMemo(
    () => ({
      ...toolbar,
      borderColor: colors.border,
      backgroundColor: colors.surface0,
    }),
    [colors.border, colors.surface0],
  );
  const noteStyle = useMemo(() => ({ color: colors.foregroundMuted }), [colors.foregroundMuted]);

  if (isPending) return <Loading />;
  return (
    <View style={screen}>
      {workspace ? (
        <View style={toolbarStyle} testID={workflowToolbarID}>
          <WorkflowPickerStyle />
          <WorkflowContextSelect
            kind="workspace"
            label={tr("Workspace")}
            value={workspace.id}
            options={workspaceOptions}
            onChange={switchWorkspace}
            colors={colors}
            compact={layout.compact}
          />
          <WorkflowContextSelect
            kind="conversation"
            label={tr("Conversation")}
            value={selectedSession}
            options={sessionOptions}
            onChange={setSessionId}
            colors={colors}
            compact={layout.compact}
          />
          {navigation && selectedSession ? (
            <View style={toolbarAction}>
              <WorkflowAction
                label={tr("Open conversation")}
                icon="ArrowUpRight"
                theme={theme}
                compact={layout.compact}
                onPress={openActive}
              />
            </View>
          ) : null}
        </View>
      ) : null}
      {error ? (
        <View style={pageNotice}>
          <SettingsAction
            label={tr("Workflows are unavailable on this host")}
            error={error.message}
            actionLabel={tr("Try again")}
            onPress={refresh}
            disabled={isFetching}
          />
        </View>
      ) : null}
      {data && !workspace ? (
        <View style={pageNotice}>
          <Text style={noteStyle}>{tr("No workspace available")}</Text>
        </View>
      ) : null}
      {data ? (
        <StudioFrame
          hostId={host.id}
          colors={colors}
          language={language}
          workspaceId={workspace?.id ?? ""}
          workspacePath={workspace?.directory ?? ""}
          canPickFiles={desktopHost.data === host.id}
          sessionId={selectedSession}
          openAgent={navigation ? openAgent : undefined}
          refreshConversations={refresh}
          conversations={conversations}
          selectConversation={selectTeamConversation}
        />
      ) : null}
    </View>
  );
}

export function WorkflowScreen(props: PluginScreenProps) {
  if (props.layout.platform !== "web" || !HtmlFrame) {
    return <NativeWorkflowScreen key={props.host.id} {...props} />;
  }
  return (
    <BrowserWorkflowScreen
      key={JSON.stringify([
        props.host.id,
        props.params.workspaceId,
        props.params.agentId,
        props.params.sessionId,
      ])}
      {...props}
    />
  );
}
