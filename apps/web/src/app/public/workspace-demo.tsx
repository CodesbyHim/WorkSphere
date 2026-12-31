"use client";

import { createContext, useContext, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";

const DemoStep = createContext<readonly [number, Dispatch<SetStateAction<number>>] | null>(null);

export function WorkspaceDemo({ children }: { children: ReactNode }) {
  const state = useState(0);
  return <DemoStep value={state}>{children}</DemoStep>;
}

export function useDemoStep() {
  const step = useContext(DemoStep);
  if (!step) throw new Error("Workspace demo controls require a WorkspaceDemo.");
  return step;
}

export function checklistStatus(step: number): "Done" | "In progress" | "To do" {
  return step >= 3 ? "Done" : step === 2 ? "In progress" : "To do";
}
