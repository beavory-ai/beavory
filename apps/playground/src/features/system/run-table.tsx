import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { FAILED } from "@/features/inspector/run-panel";
import { duration, time, tokens } from "@/lib/format";
import { WAITING, type Row } from "@/lib/run-list";
import { CUT_OFF } from "@/lib/runs";

/** `owner` heads the column of the agent or graph. */
export function RunTable({ rows, picked, onPick, owner, withTokens }: { rows: readonly Row[]; picked?: string; onPick: (row: Row) => void; owner: string; withTokens: boolean }) {
  return (
    <div className="min-w-0 rounded-md border">
      <Table>
        <TableHeader><TableRow><TableHead>Status</TableHead><TableHead>{owner}</TableHead><TableHead>Started</TableHead><TableHead className="text-right">Time</TableHead>{withTokens && <TableHead className="text-right">Tokens</TableHead>}</TableRow></TableHeader>
        <TableBody>
          {rows.map(run => {
            const { key, status, startedAt, durationMs, tokens: used } = run;
            return (
              <TableRow key={key} data-state={key === picked ? "selected" : undefined} className="cursor-pointer" onClick={() => onPick(run)}>
                <TableCell><button type="button" aria-expanded={key === picked} className={"rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50 " + (FAILED.has(status) || status === CUT_OFF ? "text-destructive" : "")}>{status === WAITING ? "waiting" : status}</button></TableCell>
                <TableCell className="max-w-48 truncate">{run.owner}</TableCell>
                <TableCell>{time(startedAt)}</TableCell>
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
