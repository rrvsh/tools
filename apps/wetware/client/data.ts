export type Row = {
  terminal?: string;
  pid?: number;
  id: string;
  name: string;
  state: string;
  runtime: string;
  turn: string;
  leaf: string;
  tools: { name: string }[];
  jobs: number;
  agents: number;
  conflict?: boolean;
  seq: number;
};
export function selectable(row: Row) {
  return (
    row.state === "saved" ||
    (typeof row.runtime === "string" && row.runtime.length > 0)
  );
}
export type Entry = {
  id: string;
  text: string;
  role: string;
  request?: string;
  time?: string;
  tool?: string;
  failed?: boolean;
  duration?: number;
  truncated?: boolean;
};
export type Pending = {
  text: string;
  mode: "steer" | "followUp";
  request: string;
  runtime: string;
  state: string;
  failed?: boolean;
};
export type Snapshot = Row & {
  entries: Entry[];
  queue: Pending[];
  streaming: string;
};
export type Directory = { sessions: Row[]; origins: string[] };
export const db = new Promise<IDBDatabase>((resolve, reject) => {
  const r = indexedDB.open("wetware-05", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("records");
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
export async function read<T>(key: string): Promise<T | undefined> {
  const store = (await db).transaction("records").objectStore("records");
  return new Promise((resolve, reject) => {
    const r = store.get(key);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
export async function write(records: Record<string, unknown>) {
  const tx = (await db).transaction("records", "readwrite");
  const store = tx.objectStore("records");
  for (const [key, value] of Object.entries(records)) {
    if (value === undefined) store.delete(key);
    else store.put(value, key);
  }
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}
export class Failure extends Error {
  constructor(readonly status: number) {
    super("request failed · " + status);
  }
}
export async function api(
  host: string,
  path: string,
  body?: object,
  signal?: AbortSignal,
  method = body ? "POST" : "GET",
) {
  if (!/^[a-z0-9-]+$/.test(host)) throw Error("unknown host");
  const res = await fetch(
    "https://" + host + ".tail26e972.ts.net:8452/v1/" + path,
    {
      method,
      headers: {
        "X-Wetware": "5",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: signal ?? AbortSignal.timeout(12000),
      cache: "no-store",
      redirect: "error",
    },
  );
  if (!res.ok) throw new Failure(res.status);
  return res;
}
export async function watch(
  host: string,
  id: string,
  signal: AbortSignal,
  receive: (s: Snapshot) => void,
) {
  const r = await api(host, `sessions/${id}/events`, undefined, signal);
  if (!r.body) throw Error("no stream");
  const stream = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (;;) {
      let timer = 0;
      const part = await Promise.race([
        stream.read(),
        new Promise<never>((_, reject) => {
          timer = window.setTimeout(() => reject(Error("stream stale")), 35000);
        }),
      ]).finally(() => clearTimeout(timer));
      if (part.done) break;
      buffer += part.value;
      let pos;
      while ((pos = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, pos);
        buffer = buffer.slice(pos + 1);
        if (line.startsWith("data:")) receive(JSON.parse(line.slice(5)));
      }
    }
  } finally {
    await stream.cancel();
  }
}
export function outstanding(local: Pending[], s: Snapshot) {
  const done = new Set(s.entries.map((e) => e.request));
  return local
    .filter((p) => !done.has(p.request))
    .map((p) =>
      p.runtime === s.runtime ? p : { ...p, state: "delivery unconfirmed" },
    );
}
