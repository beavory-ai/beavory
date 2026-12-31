import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@/app";
import { ChatStore, type Memory } from "@/lib/chat-store";
import { Connection } from "@/lib/connection";
import { applyTheme, savedTheme } from "@/lib/theme";
import "@/styles.css";

applyTheme(savedTheme());
const connection = new Connection({ baseURL: location.origin });
const store = new ChatStore(connection.client, tabMemory());
const look = () => store.setActive(!document.hidden && connection.get().status === "ready");
connection.subscribe(look);
document.addEventListener("visibilitychange", look);
// A file dropped beside the message box must not replace the page, which holds the sign-in and unsaved chats.
for (const type of ["dragover", "drop"] as const) addEventListener(type, event => { if (event.dataTransfer?.types.includes("Files")) event.preventDefault(); });
void connection.check();

/** A browser that blocks site data refuses `sessionStorage`; the page then only forgets its Sessions on a reload. */
function tabMemory(): Memory {
  try { return sessionStorage; } catch { return { getItem: () => null, setItem: () => { } }; }
}

createRoot(document.getElementById("root")!).render(<StrictMode><App connection={connection} store={store} /></StrictMode>);
