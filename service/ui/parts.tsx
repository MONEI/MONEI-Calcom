import type { ComponentProps, ReactNode } from "react";

/**
 * While `isBusy`, a button stays in the tab order and does nothing: a disabled one would lose the
 * keyboard focus. The page can show this too late for a second click: `Run` stops that one.
 */
export function Button({
  isBusy = false,
  look = "plain",
  type = "button",
  onClick,
  ...props
}: ComponentProps<"button"> & { isBusy?: boolean; look?: "plain" | "primary" | "danger" }) {
  return (
    <button
      {...props}
      type={type}
      className={look}
      onClick={isBusy ? undefined : onClick}
      aria-disabled={isBusy || undefined}
    />
  );
}

/** The first load, or its failure, of a list. Also the failure of a reload, above the old list. */
export function ListState({
  name,
  error,
  isLoading,
  isLoaded,
  onReload,
}: {
  name: string;
  error?: string;
  isLoading: boolean;
  isLoaded: boolean;
  onReload: () => void;
}) {
  if (error !== undefined) {
    return (
      <div role="alert" className="note failed">
        <p>
          We could not load your {name}. {error}
        </p>
        <Button isBusy={isLoading} onClick={onReload}>
          Try again
        </Button>
      </div>
    );
  }
  return isLoaded ? undefined : <p role="status">Loading your {name}…</p>;
}

export function Panel({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="panel" aria-label={title}>
      <div className="head">
        <h2>{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}
