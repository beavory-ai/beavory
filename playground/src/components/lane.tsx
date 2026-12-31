/** A column of a page, with its name and what can be done in it. */
export function Lane({ title, heading = title, action, bare = false, children }: {
  title: string;
  /** What its head says instead of its name. */
  heading?: React.ReactNode;
  action?: React.ReactNode;
  /** Without its head, where it is the only one. */
  bare?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section aria-label={title} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {!bare && <div className="flex h-11 shrink-0 items-center gap-1.5 border-b pr-2 pl-4"><h3 className="min-w-0 flex-1 truncate text-sm font-medium">{heading}</h3>{action}</div>}
      <div className="flex min-h-0 flex-1 flex-col">{children}</div>
    </section>
  );
}
