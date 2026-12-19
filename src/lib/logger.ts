/**
 * Structured logger — Pino-based, JSON output, log-level filtering.
 *
 * Usage:
 *   import { logger } from '../lib/logger.js';
 *   const log = logger.child({ module: 'inference' });
 *   log.info({ provider, latencyMs }, 'inference complete');
 *   log.error({ err }, 'inference failed');
 *
 * Environment:
 *   LOG_LEVEL=debug|info|warn|error (default: info)
 *   NODE_ENV=development → pretty-printed, otherwise JSON
 */

import pino from "pino";
import { journalLinePrefix, stdoutIsJournal } from "./journal-priority.js";

const VALID_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace"];
const configuredLevel = process.env.LOG_LEVEL ?? "info";
if (!VALID_LEVELS.includes(configuredLevel)) {
  console.warn(
    `[logger] Invalid LOG_LEVEL="${configuredLevel}", defaulting to "info"`,
  );
}

// Use TTY detection for pretty-printing (works without NODE_ENV setup)
const usePretty = process.stdout.isTTY === true;

const loggerOptions: pino.LoggerOptions = {
  level: VALID_LEVELS.includes(configuredLevel) ? configuredLevel : "info",
  transport: usePretty
    ? {
        target: "pino-pretty",
        options: { colorize: true, translateTime: "HH:MM:ss" },
      }
    : undefined,
  formatters: {
    level(label) {
      return { level: label };
    },
  },
  timestamp: pino.stdTimeFunctions.isoTime,
};

/** Where logger lines go: one write per log call, one complete JSON line. */
export interface LogSink {
  write(line: string): void;
  flush?(cb?: (err?: Error) => void): void;
  flushSync?(): void;
}

/**
 * Build a logger. Without a sink it is `pino(options)` with pino's default
 * destination. With a sink every line reaches it with its journal priority
 * prefix in front (`journalLinePrefix`); child loggers write to the same sink.
 */
export function buildLogger(options: pino.LoggerOptions, sink?: LogSink): pino.Logger {
  if (!sink) return pino(options);
  const prefixed: LogSink = {
    write: (line) => sink.write(journalLinePrefix(line) + line),
    flush: sink.flush?.bind(sink),
    // pino flushes synchronously after a fatal line when the stream has flushSync.
    // Looked up per call: pino's broken-pipe handler replaces the sink's flushSync.
    flushSync: sink.flushSync && (() => sink.flushSync?.()),
  };
  return pino(options, prefixed);
}

// The prefix is written only when stdout IS the journal stream (not a terminal,
// a pipe, a file or the test runner); everywhere else the logger is unchanged.
export const logger = buildLogger(
  loggerOptions,
  !usePretty && stdoutIsJournal() ? pino.destination(1) : undefined,
);

/** Create a child logger for a module. */
export function createLogger(module: string) {
  return logger.child({ module });
}
