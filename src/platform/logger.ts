import fs from "node:fs";
import winston from "winston";
import Transport from "winston-transport";
import { emitLog } from "./telemetry.ts";

const { format } = winston;
const { combine, timestamp, label, printf } = format;

const maxLogFileBytes = 5 * 1024 * 1024;
const maxLogFiles = 5;

/** Pass this with a line that must stay on this machine, see TelemetryMessages. */
export const localOnly = { localOnly: true };

const logFormat = printf(({ level, message, label, timestamp }) => {
  return `${timestamp} [${label}] ${level}: ${message}`;
});

/** Passes every line on to the telemetry collector, if one is configured. */
class TelemetryTransport extends Transport {
  override log(
    info: { level: string; message: unknown; label?: unknown; localOnly?: unknown },
    next: () => void
  ) {
    if (info.localOnly !== true) {
      const message = typeof info.message === "string" ? info.message : JSON.stringify(info.message);
      emitLog(info.level, String(info.label), message);
    }
    next();
  }
}

let shared: Transport[] | undefined;

/** One set for all loggers: files can only be rotated by a single writer. */
function sharedTransports(): Transport[] {
  if (shared) return shared;
  fs.mkdirSync("./logs", { recursive: true });
  const rotation = { maxsize: maxLogFileBytes, maxFiles: maxLogFiles, tailable: true };
  const transports = [
    new winston.transports.File({ filename: "./logs/error.log", level: "error", ...rotation }),
    new winston.transports.File({ filename: "./logs/mp3stream.log", ...rotation }),
    new TelemetryTransport(),
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.timestamp(),
        winston.format.align(),
        winston.format.printf((entry) => {
          const timestampValue =
            typeof entry.timestamp === "string" ? entry.timestamp : "";
          const level = typeof entry.level === "string" ? entry.level : "";
          const message =
            typeof entry.message === "string"
              ? entry.message
              : JSON.stringify(entry.message);
          const formattedTimestamp = timestampValue
            .slice(0, 19)
            .replace("T", " ");
          return `${formattedTimestamp} [${level}]: ${message}`;
        })
      ),
    }),
  ];
  // Every logger adds its own listeners to them.
  for (const transport of transports) transport.setMaxListeners(0);
  shared = transports;
  return transports;
}

export default function createLogger(classLabel: string): winston.Logger {
  return winston.createLogger({
    level: "info",
    format: combine(timestamp(), label({ label: classLabel }), logFormat),
    transports: sharedTransports(),
  });
}
