import { BanIcon, BotIcon, BoxIcon, CircleCheckIcon, CircleXIcon, ClockIcon, MessagesSquareIcon, SparklesIcon, UnplugIcon, WorkflowIcon, WrenchIcon } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import type { Kind } from "@/lib/trace-tree";

const KINDS = {
  chat: [MessagesSquareIcon, "bg-muted text-muted-foreground"],
  agent: [BotIcon, "bg-kind-agent/15 text-kind-agent"], graph: [WorkflowIcon, "bg-kind-node/15 text-kind-node"], node: [BoxIcon, "bg-kind-node/15 text-kind-node"],
  model: [SparklesIcon, "bg-kind-model/15 text-kind-model"], tool: [WrenchIcon, "bg-kind-tool/15 text-kind-tool"],
} as const;
export const KIND_NAMES: Readonly<Record<Kind, string>> = { chat: "Thread", agent: "Agent", graph: "Graph", node: "Node", model: "Model call", tool: "Tool call" };

/** What a step is: each kind has its own shape and colour everywhere. */
export function KindIcon({ kind }: { kind: Kind }) {
  const [Icon, colors] = KINDS[kind];
  return <span title={KIND_NAMES[kind]} className={"flex size-5 shrink-0 items-center justify-center rounded " + colors}><Icon className="size-3" /></span>;
}

const DONE = [CircleCheckIcon, "text-success"] as const, FAILED = [CircleXIcon, "text-destructive"] as const, WAITING = [ClockIcon, "text-warning"] as const, ENDED = [BanIcon, "text-muted-foreground"] as const;
const STATUSES: Readonly<Record<string, readonly [typeof BanIcon, string]>> = {
  completed: DONE, succeeded: DONE, done: DONE, passed: DONE, failed: FAILED, error: FAILED, denied: FAILED, interrupted: FAILED, "cut off": [UnplugIcon, "text-destructive"],
  waiting: WAITING, suspended: WAITING, pending: WAITING, stopped: ENDED, cancelled: ENDED,
};
export const isBad = (status: string): boolean => STATUSES[status]?.[1] === "text-destructive";
/** As people read it. */
export const statusName = (status: string): string => status === "suspended" ? "waiting" : status;

/** Beside a text that says the status, or with `label` alone. */
export function StatusIcon({ status, label = false }: { status: string; label?: boolean }) {
  const [Icon, color] = STATUSES[status] ?? [];
  const name = label ? { role: "img", "aria-label": statusName(status) } : { "aria-hidden": true };
  return Icon ? <Icon {...name} className={"size-4 shrink-0 " + color} /> : <Spinner {...name} className="size-4 shrink-0 text-kind-tool" />;
}
