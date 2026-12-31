import { createContext, useContext } from "react";
import { BellIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SidebarTrigger, useSidebar } from "@/components/ui/sidebar";

/** What waits for a person, as the menu shows it. */
export const AlertsContext = createContext({ text: "", label: "Alerts", open: () => { } });

/** The head of a page; `back` leads to the list it was opened from. */
export function Bar({ title, back, children }: { title: React.ReactNode; back?: React.ReactNode; children?: React.ReactNode }) {
  const { isMobile, state } = useSidebar(), alerts = useContext(AlertsContext);
  return (
    <header className="flex h-12 shrink-0 items-center gap-1.5 border-b px-4">
      <SidebarTrigger className="-ml-1.5 text-muted-foreground" />
      {back}
      <h2 className="min-w-0 flex-1 truncate text-base font-semibold tracking-tight">{title}</h2>
      {/* Only where the menu does not show the number. */}
      {alerts.text && (isMobile || state === "collapsed") && <Button variant="secondary" size="xs" aria-label={alerts.label} onClick={alerts.open}><BellIcon />{alerts.text}</Button>}
      {children}
    </header>
  );
}
