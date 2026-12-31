import { useSyncExternalStore } from "react";

export interface Store<T> { get(): T; subscribe(listener: () => void): () => void }
/** Renders again when the store's value changes; `get` must return the same object until then. */
export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(listener => store.subscribe(listener), () => store.get());
}
/** Renders again only when the picked value changes, which must be a string, number, boolean or null. */
export function usePicked<T, V extends string | number | boolean | null>(store: Store<T>, pick: (value: T) => V): V {
  return useSyncExternalStore(listener => store.subscribe(listener), () => pick(store.get()));
}
