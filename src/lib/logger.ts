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
import { redactSecretText } from "./redact-secrets.js";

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

const MAX_ERR_DEPTH = 8;
const MAX_ERR_ENTRIES = 100;
const NOT_WALKED = "[not logged: nested too deep or circular]";
const ENTRIES_LEFT_OUT = "[not logged: the entries after the first 100]";
const LEFT_OUT_KEY = "[more entries]";
const ERR_WITHHELD = "error text withheld: it could not be cleaned";

interface ErrWalk {
  path: Set<object>;
  visited: Set<object>;
  cyclic: boolean;
}

function cleanErrValue(raw: unknown, key: string, depth: number, walk: ErrWalk): unknown {
  let value = raw;
  if ((typeof value === "object" && value !== null) || typeof value === "function") {
    const { toJSON } = value as { toJSON?: unknown };
    if (typeof toJSON === "function") value = toJSON.call(value, key);
  }
  if (value instanceof String || value instanceof Number || value instanceof Boolean) {
    value = value.valueOf();
  }
  if (typeof value === "string") {
    return redactSecretText(value, { style: "kind", namedValues: "secret-like" });
  }
  if (typeof value === "function") return undefined;
  if (typeof value !== "object" || value === null) return value;

  if (walk.path.has(value)) walk.cyclic = true;
  const repeated = walk.path.has(value) || (walk.cyclic && walk.visited.has(value));
  if (repeated || depth > MAX_ERR_DEPTH) return NOT_WALKED;
  walk.path.add(value);
  walk.visited.add(value);
  const cleaned = Array.isArray(value)
    ? cleanErrItems(value, depth, walk)
    : cleanErrProperties(value, depth, walk);
  walk.path.delete(value);
  return cleaned;
}

function cleanErrProperties(value: object, depth: number, walk: ErrWalk): object {
  const keys = Object.keys(value);
  const cleaned = keys
    .slice(0, MAX_ERR_ENTRIES)
    .map((key) => [
      key,
      cleanErrValue((value as Record<string, unknown>)[key], key, depth + 1, walk),
    ]);
  if (keys.length > MAX_ERR_ENTRIES) cleaned.push([LEFT_OUT_KEY, ENTRIES_LEFT_OUT]);
  return Object.fromEntries(cleaned);
}

function cleanErrItems(items: unknown[], depth: number, walk: ErrWalk): unknown[] {
  const cleaned = Array.from(items.slice(0, MAX_ERR_ENTRIES), (item, i) =>
    cleanErrValue(item, String(i), depth + 1, walk),
  );
  if (items.length > MAX_ERR_ENTRIES) cleaned.push(ENTRIES_LEFT_OUT);
  return cleaned;
}

function cleanErrSerializer(err: unknown): unknown {
  try {
    const walk: ErrWalk = { path: new Set(), visited: new Set(), cyclic: false };
    return cleanErrValue(pino.stdSerializers.err(err as Error), "", 0, walk);
  } catch {
    return { message: ERR_WITHHELD };
  }
}

/**
 * Build a logger. Without a sink it is `pino(options)` with pino's default
 * destination. With a sink every line reaches it with its journal priority
 * prefix in front (`journalLinePrefix`); child loggers write to the same sink.
 */
export function buildLogger(callerOptions: pino.LoggerOptions, sink?: LogSink): pino.Logger {
  const options: pino.LoggerOptions = {
    ...callerOptions,
    serializers: { ...callerOptions.serializers, err: cleanErrSerializer },
  };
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
