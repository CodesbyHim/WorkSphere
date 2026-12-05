import express from "express";
import { errorHandler } from "./middleware/error-handler.js";
import { notFound } from "./middleware/not-found.js";
import { requestId } from "./middleware/request-id.js";
import { createRoutes } from "./routes/index.js";

export function createApp(isReady: () => boolean = () => true) {
  const app = express();

  app.disable("x-powered-by");
  app.use(requestId);
  app.use(express.json({ limit: "100kb" }));
  app.use(createRoutes(isReady));
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
