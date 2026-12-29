import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@/app";
import { ChatStore } from "@/lib/chat-store";
import { Connection } from "@/lib/connection";
import "@/styles.css";

const connection = new Connection({ baseURL: location.origin });
const store = new ChatStore(connection.client);
void connection.check();

createRoot(document.getElementById("root")!).render(<StrictMode><App connection={connection} store={store} /></StrictMode>);
