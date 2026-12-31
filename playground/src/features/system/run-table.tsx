import { isBad, KindIcon, StatusIcon, statusName } from "@/components/marks";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { duration, time, tokens } from "@/lib/format";
import type { Row } from "@/lib/run-list";
import type { RunTexts } from "@/lib/run-texts";

/** `texts` adds what each run was asked and answered. */
export function RunTable({ rows, picked, onPick, texts }: { rows: readonly Row[]; picked?: string; onPick: (row: Row) => void; texts?: ReadonlyMap<string, RunTexts> }) {
  const ofChats = rows.some(({ runs }) => runs !== undefined), withTokens = rows.some(({ run }) => !("runId" in run));
  return (
    <div className="bleed">
      <Table>
        <TableHeader><TableRow>
          <TableHead>Status</TableHead><TableHead>Name</TableHead>{texts && <><TableHead>Input</TableHead><TableHead>Output</TableHead></>}
          <TableHead>Started</TableHead>{ofChats && <TableHead className="text-right">Turns</TableHead>}<TableHead className="text-right">Time</TableHead>{withTokens && <TableHead className="text-right">Tokens</TableHead>}
        </TableRow></TableHeader>
        <TableBody>
          {rows.map(row => {
            const { key, owner, status, startedAt, durationMs, tokens: used, runs, run } = row, text = texts?.get(key);
            return (
              <TableRow key={key} data-state={key === picked ? "selected" : undefined} className="cursor-pointer" onClick={() => onPick(row)}>
                <TableCell><button type="button" aria-expanded={key === picked} className={"flex items-center gap-1.5 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50 " + (isBad(status) ? "text-destructive" : "")}><StatusIcon status={status} />{statusName(status)}</button></TableCell>
                <TableCell><span className="flex max-w-48 items-center gap-2"><KindIcon kind={"runId" in run ? "graph" : ofChats ? "chat" : key === run.id ? "agent" : "model"} /><span className="truncate font-medium">{owner}</span></span></TableCell>
                {texts && <><TableCell className="max-w-64 truncate">{text?.input}</TableCell><TableCell className="max-w-64 truncate text-muted-foreground">{text?.output}</TableCell></>}
                <TableCell className="text-muted-foreground">{time(startedAt)}</TableCell>
                {ofChats && <TableCell className="text-right tabular-nums">{runs ?? "–"}</TableCell>}
                <TableCell className="text-right tabular-nums">{duration(durationMs) || "–"}</TableCell>
                {withTokens && <TableCell className="text-right tabular-nums">{tokens(used) || "–"}</TableCell>}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
