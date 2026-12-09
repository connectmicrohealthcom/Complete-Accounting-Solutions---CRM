import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import { pool } from "@workspace/db";
import router from "./routes";
import { logger } from "./lib/logger";

const app: Express = express();

app.set("trust proxy", 1);

const sessionSecret = process.env.SESSION_SECRET;
const isProduction = process.env.NODE_ENV === "production";
if (!sessionSecret && isProduction) {
  throw new Error("SESSION_SECRET must be set in production.");
}

const usePersistentSessions = isProduction || process.env.NODE_ENV === "test";
const PgSessionStore = connectPgSimple(session);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

app.use(cors({
  origin: true,
  credentials: true,
}));
app.use(express.json({
  verify: (req, _res, buffer) => {
    if (String((req as any).url ?? "").startsWith("/api/public/booking/payment/webhook")) {
      (req as any).rawBody = Buffer.from(buffer);
    }
  },
}));
app.use(express.urlencoded({ extended: true }));

app.use(
  session({
    secret: sessionSecret ?? "development-only-secret",
    store: usePersistentSessions
      ? new PgSessionStore({
          pool,
          schemaName: "cas_private",
          tableName: "sessions",
          errorLog: (message, error) => logger.error({ err: error }, message),
        })
      : undefined,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? "none" : "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  })
);

app.use("/api", router);

export default app;
