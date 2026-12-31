import { useDefaultLayout } from "react-resizable-panels";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";

/** A browser that blocks site data refuses `localStorage`; the sizes then last until a reload. */
const SIZES = {
  getItem: (key: string) => { try { return localStorage.getItem(key); } catch { return null; } },
  setItem: (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* See above. */ } },
};

/** Columns beside each other, with a `Divider` between two of them to drag. This browser keeps the sizes; `shown` are the ids of the columns that are there now, `stacked` puts them below each other. */
export function Columns({ id, shown, stacked = false, children }: { id: string; shown: string[]; stacked?: boolean; children: React.ReactNode }) {
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({ id: "beavory." + id, panelIds: shown, storage: SIZES, onlySaveAfterUserInteractions: true });
  return <ResizablePanelGroup orientation={stacked ? "vertical" : "horizontal"} defaultLayout={defaultLayout} onLayoutChanged={onLayoutChanged} className="min-h-0 flex-1">{children}</ResizablePanelGroup>;
}

/** `size` is how wide it starts, a number of pixels or a part such as "40%"; one column of the row has none and takes the rest. A number stays when the window changes, a part changes with it. */
export function Column({ id, size, min, children }: { id: string; size?: number | string; min: number; children: React.ReactNode }) {
  return <ResizablePanel id={id} defaultSize={size} minSize={min} groupResizeBehavior={typeof size === "number" ? "preserve-pixel-size" : undefined} className="flex min-h-0 flex-col" style={{ overflow: "hidden" }}>{children}</ResizablePanel>;
}

export const Divider = ({ label }: { label: string }) => <ResizableHandle withHandle aria-label={label} />;
