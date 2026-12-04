export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogRecord {
  readonly level: LogLevel;
  readonly message: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

type LogMethod = (message: string, fields?: Record<string, unknown>) => void;

/** Logger that records every call instead of printing. */
export interface RecordingLogger {
  debug: LogMethod;
  info: LogMethod;
  warn: LogMethod;
  error: LogMethod;
  readonly records: readonly LogRecord[];
  /** Records at one level. */
  at(level: LogLevel): LogRecord[];
  /** Every record serialized to one string (message and fields) for substring assertions. */
  serialized(): string;
  /** True if `text` appears anywhere in any message or field value. */
  contains(text: string): boolean;
  clear(): void;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

export function createRecordingLogger(): RecordingLogger {
  const records: LogRecord[] = [];
  const make =
    (level: LogLevel): LogMethod =>
    (message, fields) => {
      records.push({ level, message, fields: { ...(fields ?? {}) } });
    };
  const serialized = (): string =>
    records.map((r) => `${r.level} ${r.message} ${safeStringify(r.fields)}`).join("\n");
  return {
    debug: make("debug"),
    info: make("info"),
    warn: make("warn"),
    error: make("error"),
    records,
    at: (level) => records.filter((r) => r.level === level),
    serialized,
    contains: (text) => serialized().includes(text),
    clear: () => {
      records.length = 0;
    },
  };
}
