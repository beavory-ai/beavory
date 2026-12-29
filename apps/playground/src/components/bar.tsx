import { SidebarTrigger } from "@/components/ui/sidebar";

/** The head of a page. */
export function Bar({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <header className="flex h-11 shrink-0 items-center gap-1 border-b px-3">
      <SidebarTrigger className="-ml-1.5 text-muted-foreground" />
      <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h2>
      {children}
    </header>
  );
}
