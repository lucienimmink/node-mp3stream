import fs from "node:fs";
import winston from "winston";

const { format } = winston;
const { combine, timestamp, label, printf } = format;

const logFormat = printf(({ level, message, label, timestamp }) => {
  return `${timestamp} [${label}] ${level}: ${message}`;
});

export default function createLogger(classLabel: string): winston.Logger {
  fs.mkdirSync("./logs", { recursive: true });

  return winston.createLogger({
    level: "info",
    format: combine(timestamp(), label({ label: classLabel }), logFormat),
    transports: [
      new winston.transports.File({
        filename: "./logs/error.log",
        level: "error",
      }),
      new winston.transports.File({ filename: "./logs/mp3stream.log" }),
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
    ],
  });
}
