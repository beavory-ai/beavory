import { useSyncExternalStore } from "react";

export interface Store<T> { get(): T; subscribe(listener: () => void): () => void }
/** Renders again when the store's value changes; `get` must return the same object until then. */
export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(listener => store.subscribe(listener), () => store.get());
}
