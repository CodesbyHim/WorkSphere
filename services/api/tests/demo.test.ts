import { expect, it } from "vitest";
import { demoDatabaseTarget } from "../prisma/demo.js";

const safe = {
  NODE_ENV: "development", POSTGRES_HOST: "127.0.0.1", POSTGRES_PORT: "5432",
  POSTGRES_DB: "worksphere_dev", POSTGRES_USER: "worksphere_dev", POSTGRES_PASSWORD: "synthetic-only",
};

it("accepts only an explicit local development target", () => {
  const target = demoDatabaseTarget(safe);
  expect(target.hostname).toBe("127.0.0.1");
  expect(target.pathname).toBe("/worksphere_dev");
  for (const change of [
    { NODE_ENV: "production" }, { POSTGRES_DB: "worksphere_test" },
    { POSTGRES_HOST: "db.example.test" }, { POSTGRES_HOST: "192.168.1.2" },
    { POSTGRES_HOST: "localhost" },
    { POSTGRES_PORT: "0" }, { POSTGRES_PASSWORD: "" },
  ]) expect(() => demoDatabaseTarget({ ...safe, ...change })).toThrow();
});
