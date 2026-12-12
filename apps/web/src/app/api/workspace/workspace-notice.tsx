import type { ReactNode } from "react";

export function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return <p role={error ? "alert" : "status"} className={error
    ? "rounded-lg bg-red-50 p-4 text-red-800" : "rounded-lg bg-stone-50 p-4 text-stone-700"}>{children}</p>;
}
