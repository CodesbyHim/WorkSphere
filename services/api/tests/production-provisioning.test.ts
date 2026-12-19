import { expect, it } from "vitest";
import { parseProvisioningInput, validateProductionTarget } from "../src/provisioning/production.js";

const env = {
  NODE_ENV: "production", POSTGRES_HOST: "postgres", POSTGRES_PORT: "5432",
  POSTGRES_USER: "worksphere_runtime", POSTGRES_PASSWORD: "synthetic-only", POSTGRES_DB: "worksphere_prod",
};
const input = {
  organizationSlug: "evaluation-workspace",
  owner: { email: "owner@example.test", password: "synthetic-owner-secret" },
  manager: { email: "manager@example.test", password: "synthetic-manager-secret" },
  employee: { email: "employee@example.test", password: "synthetic-employee-secret" },
};

it("requires the explicit production database and restricted role", () => {
  expect(validateProductionTarget(env, "worksphere_prod")).toContain("postgres:5432/worksphere_prod");
  for (const change of [
    { NODE_ENV: "development" }, { POSTGRES_HOST: "localhost" },
    { POSTGRES_USER: "worksphere_migrator" }, { POSTGRES_DB: "worksphere_dev" },
    { POSTGRES_PASSWORD: "" },
  ]) expect(() => validateProductionTarget({ ...env, ...change }, "worksphere_prod")).toThrow();
  expect(() => validateProductionTarget(env, "worksphere_test")).toThrow();
});

it("requires distinct synthetic accounts and valid passwords", () => {
  expect(parseProvisioningInput(input)).toEqual(input);
  expect(() => parseProvisioningInput({ ...input, employee: input.owner })).toThrow();
  expect(() => parseProvisioningInput({ ...input, owner: { ...input.owner, password: "short" } })).toThrow();
  expect(() => parseProvisioningInput({ ...input, owner: { ...input.owner, email: "person@example.com" } })).toThrow();
  expect(() => parseProvisioningInput({ ...input, extra: true })).toThrow();
});
