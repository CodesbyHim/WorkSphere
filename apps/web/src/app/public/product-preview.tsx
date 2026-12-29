"use client";

import { useState } from "react";
import { checklistStatus, useDemoStep } from "./workspace-demo";

const taskRows = [
  { title: "Approve launch brief", owner: "Ravi Shah", initials: "RS", status: "Done", priority: "High" },
  { title: "Review the delivery plan", owner: "Alex Morgan", initials: "AM", status: "Done", priority: "Medium" },
  { title: "Draft launch checklist", owner: "Maya Chen", initials: "MC", status: "To do", priority: "High" },
  { title: "Prepare the handoff notes", owner: "Alex Morgan", initials: "AM", status: "To do", priority: "Medium" },
] as const;

const views = ["Tasks", "Milestones", "Activity"] as const;
type View = typeof views[number];

type TaskRow = Omit<typeof taskRows[number], "status"> & { status: "Done" | "To do" | "In progress" };

function Tasks({ rows }: { rows: TaskRow[] }) {
  return <ul className="preview-rows">{rows.map(task => <li key={task.title}>
    <div className="preview-task-title"><span>{task.title}</span><small>{task.priority} priority</small></div>
    <span className="preview-owner"><span aria-hidden="true">{task.initials}</span>{task.owner}</span>
    <span className="preview-status" data-status={task.status}>{task.status}</span>
  </li>)}</ul>;
}

function Milestones({ rows }: { rows: TaskRow[] }) {
  const complete = rows.filter(task => task.status === "Done").length;
  const percentage = complete / rows.length * 100;
  return <div className="preview-milestones">
    <ul className="preview-rows">
      <li><div className="preview-task-title"><span>Launch planning</span><small>Two tasks complete</small></div><span className="preview-status" data-status="Done">Complete</span></li>
      <li><div className="preview-task-title"><span>Team handoff</span><small>Checklist and handoff notes</small></div><span className="preview-status" data-status="In progress">In progress</span></li>
    </ul>
    <div className="preview-metric"><strong>{percentage}%</strong><label htmlFor="preview-completion">Project completion</label>
      <progress id="preview-completion" value={complete} max={rows.length} /><small>{complete} of {rows.length} tasks complete</small>
    </div>
  </div>;
}

function Activity({ step }: { step: number }) {
  return <ol className="preview-rows preview-activity">
    {step >= 2 && <li><div className="preview-task-title"><span>{step >= 3 ? "Maya completed the launch checklist" : "Maya moved the launch checklist to In progress"}</span><small>Task status changed</small></div><span className="preview-status" data-status="In progress">Notification</span></li>}
    {step === 1 && <li><div className="preview-task-title"><span>Maya was assigned the launch checklist</span><small>Task assignment changed</small></div></li>}
    <li><div className="preview-task-title"><span>Alex finished the delivery plan review</span><small>Task status changed</small></div></li>
    <li><div className="preview-task-title"><span>Ravi created the Team handoff milestone</span><small>Milestone created</small></div></li>
  </ol>;
}

export function ProductPreview() {
  const [view, setView] = useState<View>("Tasks");
  const [step] = useDemoStep();
  const rows = taskRows.map<TaskRow>(task => task.initials === "MC" ? { ...task, status: checklistStatus(step) } : task);
  return <div className="preview-window">
    <div className="preview-window-bar"><span>Sample workspace</span><span>Illustrative data</span></div>
    <div className="preview-layout">
      <div className="preview-project">
        <span className="preview-key" translate="no">STUDIO</span>
        <h3>Studio Launch</h3>
        <div role="group" aria-label="Preview views" className="preview-views">{views.map(item =>
          <button key={item} type="button" aria-pressed={view === item} aria-controls="preview-view" onClick={() => setView(item)}>{item}</button>)}</div>
      </div>
      <section className="preview-content" id="preview-view" aria-labelledby="preview-view-heading">
        <h4 id="preview-view-heading">{view}</h4>
        {view === "Tasks" ? <Tasks rows={rows} /> : view === "Milestones" ? <Milestones rows={rows} /> : <Activity step={step} />}
      </section>
    </div>
  </div>;
}
