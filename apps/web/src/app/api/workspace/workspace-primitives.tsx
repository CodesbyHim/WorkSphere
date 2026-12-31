import type { ReactNode } from "react";

const paths = {
  home: "M3 10.5 12 3l9 7.5V21H3z M9 21v-7h6v7",
  projects: "M3 7h7l2 2h9v11H3z M3 7V4h6l2 2h8v3",
  people: "M16 21v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2 M13 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0z M17 4a3.5 3.5 0 0 1 0 7 M21 21v-2a4 4 0 0 0-3-4",
  settings: "M4 7h16M4 17h16M8 4v6m8 4v6",
  mail: "M3 5h18v14H3z M3 6l9 7 9-7",
  history: "M3 12a9 9 0 1 1 2.6 6.4M3 5v7h7m2-5v5l3 2",
  shield: "M12 22s7-3 7-10V5l-7-3-7 3v7c0 7 7 10 7 10z M9 12l2 2 4-4",
  user: "M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2 M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0z",
  plus: "M12 5v14M5 12h14",
  menu: "M4 6h16M4 12h16M4 18h16",
  close: "m6 6 12 12M18 6 6 18",
  bell: "M18 8a6 6 0 0 0-12 0c0 8-3 8-3 10h18c0-2-3-2-3-10m-8 13h4",
  building: "M4 21h16M6 21V4h12v17M10 8h.01m4 0h.01M10 12h.01m4 0h.01M10 16h.01m4 0h.01",
  chevron: "m7 10 5 5 5-5",
  arrow: "M5 12h14m-5-5 5 5-5 5",
  logout: "M11 4H4v16h7m-1-8h10m-4-4 4 4-4 4",
  filter: "M4 6h16M7 12h10m-7 6h4",
  search: "M15 15l5 5M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0z",
  flag: "M5 21V4m0 1c5-5 9 5 15 0v10c-6 5-10-5-15 0",
  check: "m5 12 4 4 10-10",
  paperclip: "m8 13 6-6a2.1 2.1 0 0 1 3 3l-8 8a4 4 0 0 1-6-6l9-9a5.5 5.5 0 0 1 8 8l-8 8",
  calendar: "M4 5h16v16H4zM8 3v4m8-4v4M4 10h16",
  activity: "M3 12h4l3-7 4 14 3-7h4",
} as const;

export type WorkspaceIconName = keyof typeof paths;

export function WorkspaceIcon({ name, size = 18 }: { name: WorkspaceIconName; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" className="workspace-icon"><path d={paths[name]} /></svg>;
}

export function WorkspaceAvatar({ name }: { name: string }) {
  const initials = name.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0] ?? "").join("").toLocaleUpperCase();
  return <span aria-hidden="true" className="workspace-avatar">{initials || "?"}</span>;
}

const labels: Record<string, string> = {
  TODO: "To do", IN_PROGRESS: "In progress", IN_REVIEW: "In review", DONE: "Done", BLOCKED: "Blocked",
  LOW: "Low", MEDIUM: "Medium", HIGH: "High", URGENT: "Urgent",
};

export function workLabel(value: string) {
  return Object.hasOwn(labels, value) ? labels[value] : value;
}

export function WorkspaceBadge({ children, tone = "neutral" }: { children: ReactNode; tone?: string }) {
  return <span className="workspace-badge" data-tone={tone}>{children}</span>;
}

export function WorkBadge({ value }: { value: string }) {
  return <WorkspaceBadge tone={value.toLowerCase().replaceAll("_", "-")}>{workLabel(value)}</WorkspaceBadge>;
}

export function WorkspaceTableCell({ label, children, actions = false }: { label: string; children: ReactNode; actions?: boolean }) {
  return <td role="cell" data-column={label} data-actions={actions || undefined}>
    <span className="workspace-cell-label" aria-hidden="true">{label}</span><div className="min-w-0">{children}</div>
  </td>;
}
