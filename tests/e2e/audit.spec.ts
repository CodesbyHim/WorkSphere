import type { Page } from "@playwright/test";
import { expect, test } from "./test-fixtures.js";

test.use({trace:"off",screenshot:"off"});
const workspace="/api/workspace";
const orgId="00000000-013b-4000-8000-000000000001";
const projectId="00000000-013b-4000-8000-000000000061";
const org=`${workspace}/organizations/${orgId}`;
async function login(page:Page,username:string){
  const password=process.env.E2E_PASSWORD;if(!password)throw new Error("Isolated browser fixture password required.");
  await page.goto("/login");await page.getByLabel("Email",{exact:true}).fill(`${username}@example.test`);await page.getByLabel("Password",{exact:true}).fill(password);
  await page.getByRole("button",{name:"Sign in",exact:true}).click();await expect(page.getByRole("button",{name:"Account menu"})).toBeVisible();
}

test("owners browse persisted organization events, filter pages, and keep the feed usable on mobile",async({page},testInfo)=>{
  await login(page,"cobalt-owner");await expect(page.getByRole("link",{name:"Audit history",exact:true})).toBeVisible();
  await page.getByRole("link",{name:"Audit history",exact:true}).click();await expect(page.getByText("Organization audit history",{exact:true})).toBeVisible();
  await expect(page.getByRole("heading",{name:"Project settings updated"}).first()).toBeVisible();
  await page.getByLabel("Filter by event type").selectOption("project.updated");
  await expect(page.getByRole("heading",{name:"Project settings updated"}).first()).toBeVisible();
  await page.getByRole("button",{name:"Load more events"}).click();
  await expect(page.getByRole("heading",{name:"Project settings updated"})).toHaveCount(55);
  await page.screenshot({ path: testInfo.outputPath("organization-audit-desktop.png") });
  await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("organization-audit-mobile.png") });
});

test("a granted auditor can browse project history but not organization history",async({page})=>{
  await login(page,"auditor");await expect(page.getByRole("link",{name:"Audit history",exact:true})).toHaveCount(0);
  await page.goto(`${org}/audit`);await expect(page.getByRole("heading",{name:"Audit history unavailable"})).toBeVisible();
  const response=page.waitForResponse(value=>value.url().includes(`/organizations/${orgId}/projects/${projectId}/audit-events`)&&value.ok());
  await page.goto(`${org}/projects/${projectId}/audit`);await expect(page.getByText("Project audit history",{exact:true})).toBeVisible();await response;
  await expect(page.getByRole("heading",{name:"Project settings updated"}).first()).toBeVisible();
});

test("manager and platform flag alone do not expose audit navigation or routes",async({browser})=>{
  for(const name of ["shared","platform-admin"]){
    const context=await browser.newContext();
    try{
      const page=await context.newPage();await login(page,name);await page.goto(org);
      await page.getByRole("button",{name:"Account menu"}).click();
      await expect(page.getByText(`${name}@example.test`,{exact:true})).toBeVisible();
      await page.keyboard.press("Escape");
      if(name==="platform-admin") await expect(page.getByText("This organization is no longer available.")).toBeVisible();
      else await expect(page.getByLabel("Current organization").locator("option:checked")).toHaveText("Fixture cobalt · manager");
      await expect(page.getByRole("link",{name:"Audit history",exact:true})).toHaveCount(0);
      const response=await page.request.get(`/api/v1/organizations/${orgId}/audit-events`);
      expect([403,404]).toContain(response.status());
      await page.goto(`${org}/audit`);
      if(name==="shared") await expect(page.getByRole("heading",{name:"Audit history unavailable"})).toBeVisible();
      else await expect(page.getByText("This organization is no longer available.")).toBeVisible();
    }finally{await context.close();}
  }
});

test("owner demotion withdraws open organization audit history after access reconciliation",async({page,context})=>{
  await login(page,"transfer-owner");await page.goto(`${workspace}/organizations/00000000-013b-4000-8000-000000000005/members`);
  const auditTab=await context.newPage();
  const admin="/api/workspace/organizations/00000000-013b-4000-8000-000000000005";
  const eventStream=auditTab.waitForResponse(response=>response.url().endsWith("/organizations/00000000-013b-4000-8000-000000000005/events")&&response.ok());
  await auditTab.goto(`${admin}/audit`);await eventStream;await expect(auditTab.getByText("Organization audit history",{exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Transfer ownership to cobalt-owner"}).click();
  const dialog=page.getByRole("dialog",{name:"Transfer ownership"});await dialog.getByLabel("Current password").fill(process.env.E2E_PASSWORD!);
  await dialog.getByRole("button",{name:"Confirm ownership transfer"}).click();
  await expect(page.getByText("Ownership transferred to cobalt-owner. Your role is now manager.")).toBeVisible();
  await expect(auditTab.getByRole("heading",{name:"Audit history unavailable"})).toBeVisible();
  await expect(auditTab.getByRole("link",{name:"Audit history",exact:true})).toHaveCount(0);
  await auditTab.close();
});

test("project grant revocation removes an auditor's open project audit history",async({page,browser})=>{
  const auditorContext=await browser.newContext();
  try{
    const auditor=await auditorContext.newPage();await login(auditor,"auditor");
    const projectAudit=`${org}/projects/${projectId}/audit`;
    await auditor.goto(projectAudit);await expect(auditor.getByText("Project audit history",{exact:true})).toBeVisible();
    await login(page,"cobalt-owner");await page.goto(`${org}/projects/${projectId}`);
    await page.getByRole("button",{name:"Manage project access"}).click();
    await page.getByRole("button",{name:"Revoke access for auditor"}).click();
    const confirmation=page.getByRole("dialog",{name:"Revoke project access for auditor?"});
    await confirmation.getByRole("button",{name:"Confirm revocation"}).click();
    await expect(auditor.getByRole("heading",{name:"Audit history unavailable"})).toBeVisible();
  }finally{await auditorContext.close();}
});
