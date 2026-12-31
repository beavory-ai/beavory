import logo from "@/logo.svg";

/** What a page says while it has nothing to show yet. */
export function Hero({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="m-auto flex max-w-2xl flex-col items-center gap-3 px-4 text-center">
      <img src={logo} alt="" className="mb-3 size-20 md:size-24" />
      <h2 className="text-3xl font-semibold tracking-tight wrap-anywhere text-balance md:text-4xl">{title}</h2>
      {children && <div className="max-w-md text-sm text-pretty text-muted-foreground">{children}</div>}
    </div>
  );
}
