import { randomUUID } from "node:crypto";
import { graph, type Edge, type Graph, type Node, type Template } from "../shared/workflows.js";
import { feedbackFlowView } from "./graph-core/graph/feedback.js";
import {
  flattenSubgraphs,
  migrateReferenceEdges,
  normalizeLegacyNodes,
  stageLabel,
  validateFlow,
} from "./graph-core/graph/index.js";

const FLOW_OUT = "flow-out";
const FLOW_IN = "flow-in";

export function draft(name: string): Template {
  return {
    id: `tpl-${randomUUID()}`,
    name,
    description: "",
    revision: 1,
    mode: "mode1",
    nodes: [
      {
        id: "start",
        kind: "start",
        data: { label: stageLabel("start", "mode1") },
        position: { x: 20, y: 80 },
      },
      {
        id: "role",
        kind: "agent",
        data: {
          label: "Agent",
          systemPrompt: "Complete the assigned task and summarize the result.",
          retryLimit: 3,
        },
        position: { x: 210, y: 80 },
      },
      {
        id: "end",
        kind: "end",
        data: { label: stageLabel("end", "mode1") },
        position: { x: 400, y: 80 },
      },
    ],
    lines: [
      {
        id: "start-role",
        source: "start",
        target: "role",
        sourceHandle: FLOW_OUT,
        targetHandle: FLOW_IN,
      },
      {
        id: "role-end",
        source: "role",
        target: "end",
        sourceHandle: FLOW_OUT,
        targetHandle: FLOW_IN,
      },
    ],
  };
}

export function normalize(input: Graph, depth = 0): Graph {
  if (depth > 1) throw new Error("Subgraphs can only be nested one level");
  const incoming = graph.parse({ ...input, nodes: normalizeLegacyNodes(input.nodes) });
  for (const node of incoming.nodes) {
    if (node.kind === "start" || node.kind === "end" || node.kind === "pause") {
      node.data.label = stageLabel(node.kind, incoming.mode);
    }
    if (node.kind === "database") delete node.data.conn;
    if (node.kind === "subgraph" && node.data.graph) {
      node.data.graph = JSON.parse(
        JSON.stringify(normalize(graph.parse(node.data.graph), depth + 1)),
      );
    }
  }
  return graph.parse(migrateReferenceEdges(incoming));
}

export function issues(input: Graph) {
  if (new Set(input.lines.map((line) => line.id)).size !== input.lines.length)
    return ["Connection IDs must be unique"];
  const report = validateFlow(input);
  return report.issues.map((issue: { message: string }) => issue.message);
}

export function compile(input: Graph) {
  const problems = issues(input);
  if (problems.length) throw new Error(problems.join("\n"));
  if (input.mode !== "mode1")
    throw new Error("Select orchestration mode before running a workflow");
  const expanded = graph.parse(flattenSubgraphs(input));
  const steps = new Map(
    expanded.nodes.filter((node) => node.kind !== "proxy").map((node) => [node.id, node]),
  );
  const aliases = new Map(
    expanded.nodes
      .filter((node) => node.kind === "proxy")
      .map((node) => [node.id, node.proxySourceId ?? node.id]),
  );
  const canonical = (id: string) => aliases.get(id) ?? id;
  const edges = expanded.lines.map((edge) => ({
    ...edge,
    source: canonical(edge.source),
    target: canonical(edge.target),
  }));
  const flow = edges.filter(
    (edge) => edge.sourceHandle === FLOW_OUT && edge.targetHandle === FLOW_IN,
  );
  const feedback = new Set<string>(
    feedbackFlowView(expanded).feedback.map((edge: { id: string }) => edge.id),
  );
  const forward = flow.filter((edge) => !feedback.has(edge.id));
  const starts = [...steps.values()].filter((node) => node.kind === "start");
  const ends = [...steps.values()].filter((node) => node.kind === "end");
  if (starts.length !== 1 || ends.length === 0)
    throw new Error("Use one start node and at least one end node");
  for (const connection of edges.filter((edge) => edge.sourceHandle === "db-out")) {
    const database = steps.get(connection.source);
    if (
      database?.data.dbType === "server" ||
      (database?.data.dbKind && database.data.dbKind !== "sqlite") ||
      typeof database?.data.localPath !== "string" ||
      !database.data.localPath.trim()
    ) {
      throw new Error("Use a local SQLite file for connected database nodes");
    }
  }
  for (const node of steps.values()) {
    if (
      node.kind === "group" &&
      (!Array.isArray(node.data.memberIds) || !node.data.memberIds.length)
    ) {
      throw new Error(`Add role nodes to team ${label(node)} before running`);
    }
  }
  const reached = new Set<string>();
  const path = new Set<string>();
  function visit(id: string) {
    if (path.has(id)) throw new Error("The forward flow contains a cycle");
    if (reached.has(id)) return;
    reached.add(id);
    path.add(id);
    for (const edge of forward) if (edge.source === id) visit(edge.target);
    path.delete(id);
  }
  visit(starts[0]!.id);
  if (!ends.some((node) => reached.has(node.id)))
    throw new Error("Connect the start node to an end node");
  return { steps, edges, flow, forward, feedback, start: starts[0]!.id, ends, reachable: reached };
}

export type Plan = ReturnType<typeof compile>;
export function label(node: Node) {
  return typeof node.data.label === "string" ? node.data.label : node.id;
}
export function condition(edge: Edge, passed: boolean, output: string) {
  if (!edge.condition) return passed;
  if (edge.condition.type === "pass") return passed;
  if (edge.condition.type === "fail") return !passed;
  const phrase = edge.condition.label?.trim();
  return !!phrase && output.toLowerCase().includes(phrase.toLowerCase());
}
