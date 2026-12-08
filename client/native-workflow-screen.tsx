import { useQuery } from "@tanstack/react-query";
import { type PluginScreenProps, usePaseo } from "@getpaseo/plugin/client";
import { SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useLabels } from "./labels.js";
import { WorkflowContent } from "./workflow-panel.js";

const screenStyle = { flex: 1 } as const;
const pickerStyle = { paddingHorizontal: 16, paddingTop: 12 } as const;

export function NativeWorkflowScreen({
  host,
  layout,
  navigation,
  openScreen,
  params,
  theme,
}: PluginScreenProps) {
  const tr = useLabels();
  const paseo = usePaseo();
  const list = useQuery({
    queryKey: ["workflow-workspaces", host.id],
    queryFn: () => paseo.workspaces.list(),
    refetchInterval: 10000,
  });
  const [selection, setSelection] = useState<string | undefined>(params.workspaceId);
  const options = useMemo(
    () =>
      (list.data?.entries ?? [])
        .filter(
          (workspace) =>
            !workspace.archivingAt && !workspace.background && workspace.workspaceDirectory,
        )
        .map(({ id, name, projectDisplayName }) => ({
          value: id,
          label:
            projectDisplayName && projectDisplayName !== name
              ? `${projectDisplayName} / ${name}`
              : name,
        })),
    [list.data],
  );
  const active = options.find((workspace) => workspace.value === selection) ?? options[0];
  const openAgent = useCallback(
    (agentId: string) => navigation?.openAgent({ agentId }),
    [navigation],
  );
  const openTeam = useCallback(
    (agentId: string) => {
      if (active) openScreen({ screenId: "team", params: { workspaceId: active.value, agentId } });
    },
    [active, openScreen],
  );
  const textStyle = useMemo(() => ({ color: theme.colors.foreground, padding: 16 }), [theme]);
  return (
    <View style={screenStyle}>
      {active ? (
        <>
          <View style={pickerStyle}>
            <SettingsSelect
              label={tr("Workspace")}
              value={active.value}
              options={options}
              onValueChange={setSelection}
            />
          </View>
          <WorkflowContent
            hostId={host.id}
            theme={theme}
            layout={layout}
            workspaceId={active.value}
            openAgent={navigation ? openAgent : undefined}
            openTeam={openTeam}
          />
        </>
      ) : (
        <Text style={textStyle}>
          {list.error?.message ??
            tr(list.isPending ? "Loading workspaces…" : "No workspace available")}
        </Text>
      )}
    </View>
  );
}
