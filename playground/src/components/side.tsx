import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";

export function Side({ side, title, open, onOpen, children }: { side: "left" | "right"; title: string; open: boolean; onOpen: (open: boolean) => void; children: React.ReactNode }) {
  return (
    <Sheet open={open} onOpenChange={onOpen}>
      <SheetContent side={side} className={"gap-0 " + (side === "left" ? "pt-10" : "")}>
        <SheetHeader className="sr-only"><SheetTitle>{title}</SheetTitle><SheetDescription>{title}</SheetDescription></SheetHeader>
        {children}
      </SheetContent>
    </Sheet>
  );
}
