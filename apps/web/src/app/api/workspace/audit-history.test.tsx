import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/auth-client";
import { AuditHistory, describeAuditAction } from "./audit-history";
import { WorkspaceQueryProvider } from "./workspace-query";

const { apiRequest, getSessionGeneration } = vi.hoisted(() => ({ apiRequest: vi.fn(), getSessionGeneration: vi.fn(() => 3) }));
vi.mock("@/lib/auth-client", () => ({ apiRequest, getSessionGeneration, ApiError: class ApiError extends Error { constructor(public status:number,public code:string){super(code);} } }));
afterEach(()=>{cleanup();apiRequest.mockReset();});
const event=(id:string,action:"organization.created"|"unknown"="organization.created")=>({id,action,occurredAt:"2026-12-14T10:00:00.000Z",actor:{kind:"unavailable" as const,displayName:"Unavailable actor"},subject:{type:"organization",id:"historical <img src=x onerror=alert(1)>"},details:{}});
function renderAudit(role:"owner"|"auditor"|"manager"="owner") { return render(<WorkspaceQueryProvider userId="verified-user"><AuditHistory organizationId="org-a" role={role} organizationName="Northwind" projectId={role==="auditor"?"project-a":undefined} projectName="Project A"/></WorkspaceQueryProvider>); }

it("loads owner organization history and renders safe human-readable actor and subject text",async()=>{
  apiRequest.mockResolvedValue({data:[event("event-a")],nextCursor:null});renderAudit();
  expect(await screen.findByText("Organization audit history")).toBeTruthy();
  expect(await screen.findByText("Organization created")).toBeTruthy();expect(screen.getByText("Unavailable actor · Organization")).toBeTruthy();
  expect(screen.queryByRole("img")).toBeNull();
  expect(apiRequest).toHaveBeenCalledWith("organizations/org-a/audit-events?limit=50","GET",undefined,{signal:expect.any(AbortSignal)});
});

it("supports filter reset, cursor pagination and de-duplicates events",async()=>{
  apiRequest.mockImplementation(async(path:string)=>path.includes("cursor=")?{data:[event("event-a"),event("event-b","unknown")],nextCursor:null}:{data:[event("event-a")],nextCursor:"signed-cursor"});
  renderAudit();await screen.findByText("Unavailable actor · Organization");fireEvent.change(screen.getByLabelText("Filter by event type"),{target:{value:"milestone.created"}});
  await waitFor(()=>expect(apiRequest).toHaveBeenCalledWith("organizations/org-a/audit-events?limit=50&action=milestone.created","GET",undefined,{signal:expect.any(AbortSignal)}));
  fireEvent.click(await screen.findByRole("button",{name:"Load more events"}));
  await waitFor(()=>expect(apiRequest).toHaveBeenCalledWith("organizations/org-a/audit-events?limit=50&action=milestone.created&cursor=signed-cursor","GET",undefined,{signal:expect.any(AbortSignal)}));
  await waitFor(()=>expect(screen.getAllByRole("heading",{name:"Other organization event"})).toHaveLength(1));
  expect(screen.getAllByRole("heading",{name:"Organization created"})).toHaveLength(1);
});

it("keeps existing rows and offers retry when continuation fails",async()=>{
  apiRequest.mockImplementation(async(path:string)=>{
    if(path.includes("cursor="))return Promise.reject(new ApiError(503,"UNAVAILABLE"));
    return {data:[event("event-a")],nextCursor:"cursor-1"};
  });renderAudit();await screen.findByText("Unavailable actor · Organization");fireEvent.click(screen.getByRole("button",{name:"Load more events"}));
  expect(await screen.findByRole("button",{name:"Retry loading more"},{timeout:5000})).toBeTruthy();expect(screen.getAllByRole("heading",{name:"Organization created"})).toHaveLength(1);
});

it("denies manager organization history without sending an audit request",()=>{renderAudit("manager");expect(screen.getByRole("alert").textContent).toContain("do not have access");expect(apiRequest).not.toHaveBeenCalled();});
it("scopes an auditor read to the selected project endpoint",async()=>{apiRequest.mockResolvedValue({data:[event("event-a")],nextCursor:null});renderAudit("auditor");await screen.findByText("Unavailable actor · Organization");expect(apiRequest).toHaveBeenCalledWith("organizations/org-a/projects/project-a/audit-events?limit=50","GET",undefined,{signal:expect.any(AbortSignal)});});
it("maps supported and unknown actions to safe copy",()=>{expect(describeAuditAction("milestone.updated")).toBe("Milestone updated");expect(describeAuditAction("unknown")).toBe("Other organization event");});
it("shows the empty collection state",async()=>{apiRequest.mockResolvedValue({data:[],nextCursor:null});renderAudit();expect(await screen.findByText("No audit events are available yet.")).toBeTruthy();});
it("shows a generic recoverable request error without backend details",async()=>{
  apiRequest.mockRejectedValueOnce(new ApiError(500,"PRIVATE_INTERNAL_DETAIL"));renderAudit();
  expect(await screen.findByText("Audit history is temporarily unavailable. Please try again.")).toBeTruthy();
  expect(screen.queryByText("PRIVATE_INTERNAL_DETAIL")).toBeNull();apiRequest.mockResolvedValue({data:[],nextCursor:null});
  fireEvent.click(screen.getByRole("button",{name:"Retry"}));expect(await screen.findByText("No audit events are available yet.")).toBeTruthy();
});
