import { createHmac, randomUUID } from "node:crypto";
import request from "supertest";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import type { AuthDependencies } from "../src/routes/auth.routes.js";

const secret=Buffer.alloc(32,8).toString("base64url");
const config=parseEnvironment({POSTGRES_PASSWORD:"fixture",REDIS_PASSWORD:"fixture",AUTH_JWT_SECRET:secret,AUTH_TRUSTED_ORIGIN:"http://localhost:3000"});
if(!config.success)throw new Error("Invalid test configuration");
const session=randomUUID(),proof=createHmac("sha256",Buffer.from(secret,"base64url")).update(`csrf:${session}`).digest("base64url");
const app=createApp({postgres:async()=>true,redis:async()=>true,analytics:async()=>true},()=>true,{sessions:{authenticate:async()=>({identity:{id:randomUUID()},sessionId:session})},redis:{} as never,config:config.data,prisma:{} as never} as unknown as AuthDependencies);
const path=`/api/v1/organizations/${randomUUID()}/projects/${randomUUID()}/workflow-rules`;
function post(body:object){return request(app).post(path).set("Origin","http://localhost:3000").set("X-CSRF-Token",proof).set("Cookie",[`ws_access=fake`,`ws_csrf=${proof}`]).set("Content-Type","application/json").send(body);}

it.each([
  {fromStatus:"TODO",toStatus:"TODO",recipientPolicy:"assignee"},
  {fromStatus:"TODO",toStatus:"DONE",recipientPolicy:"all"},
  {fromStatus:"UNKNOWN",toStatus:"DONE",recipientPolicy:"assignee"},
  {fromStatus:"TODO",toStatus:"DONE",recipientPolicy:"assignee",enabled:"false"},
  {fromStatus:"TODO",toStatus:"DONE",recipientPolicy:"assignee",extra:true},
])("rejects an invalid rule body before database access: %j",async body=>{
  const response=await post(body).expect(400);
  expect(response.body.error).toMatchObject({code:"INVALID_BODY",requestId:expect.any(String)});
});

it("requires trusted-origin and session CSRF proof for rule writes",async()=>{
  const body={fromStatus:"TODO",toStatus:"DONE",recipientPolicy:"assignee"};
  await request(app).post(path).set("Cookie","ws_access=fake").send(body).expect(403);
  await request(app).post(path).set("Origin","http://untrusted.test").set("X-CSRF-Token",proof).set("Cookie",[`ws_access=fake`,`ws_csrf=${proof}`]).send(body).expect(403);
});
