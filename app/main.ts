import * as net from "net";
import {
  parse,
  bulk,
  simple,
  err,
  nullBulkStr,
  simpleInt,
  respArr,
  nullArr,
} from "./resp";
import { start } from "repl";

type Entry = { value: string | Array<string>; expiresAt: number | null };
type Waiter = {
  onValue: (value: string) => void;
  timer: ReturnType<typeof setTimeout> | null;
};
const waiters = new Map<string, Waiter[]>();
const store = new Map<string, Entry>();

function getLive(key: string): Entry | undefined {
  const entry = store.get(key);
  if (
    entry !== undefined &&
    entry.expiresAt !== null &&
    entry.expiresAt <= Date.now()
  ) {
    store.delete(key);
    return undefined;
  }
  return entry;
}
function removeWaiter(key: string, waiter: Waiter) {
  const queue = waiters.get(key);
  if (!queue) return;
  const i = queue.indexOf(waiter);
  if (i !== -1) queue.splice(i, 1);
  if (queue.length === 0) waiters.delete(key);
}
function serveWaiters(key: string) {
  const queue = waiters.get(key);
  const entry = store.get(key);
  if (!queue || !entry || !Array.isArray(entry.value)) return;
  const list = entry.value;

  while (queue.length > 0 && list.length > 0) {
    const waiter = queue.shift()!; // oldest first
    if (waiter.timer) clearTimeout(waiter.timer); // cancel its timeout
    waiter.onValue(list.shift()!);
  }
  if (list.length === 0) store.delete(key);
  if (queue.length === 0) waiters.delete(key);
}

//server
const server: net.Server = net.createServer((connection: net.Socket) => {
  // Handle connection
  let buffer = Buffer.alloc(0);
  connection.on("data", (data: Buffer) => {
    buffer = Buffer.concat([buffer, data]);
    while (true) {
      let result;
      try {
        result = parse(buffer);
      } catch {
        connection.write(err("Protocol error"));
        connection.end();
        buffer = Buffer.alloc(0);
        return;
      }
      if (!result) break;

      buffer = buffer.subarray(result.next);
      const command = result.value;
      if (!Array.isArray(command) || typeof command[0] !== "string") {
        connection.write(err("invalid command format"));
        continue;
      }
      const [name, ...args] = command as string[];

      const cmd = name.toLowerCase();
      if (cmd === "ping") {
        connection.write(simple("PONG"));
      } else if (cmd === "echo") {
        if (args.length !== 1) {
          connection.write(err("wrong number of arguments for 'echo' command"));
        } else {
          connection.write(bulk(args[0]));
        }
      } else if (cmd === "set") {
        if (args.length < 2) {
          connection.write(err("wrong number of arguments for 'set' command"));
        } else {
          if (args.length === 2) {
            store.set(args[0], { value: args[1], expiresAt: null });
            connection.write(simple("OK"));
          } else {
            const ms = parseInt(args[3], 10);
            if (
              args.length === 4 &&
              args[2].toLowerCase() === "px" &&
              !Number.isNaN(ms) &&
              ms > 0
            ) {
              store.set(args[0], {
                value: args[1],
                expiresAt: Date.now() + ms,
              });
              connection.write(simple("OK"));
            } else {
              connection.write(err("syntax error"));
            }
          }
        }
      } else if (cmd === "get") {
        if (args.length !== 1)
          connection.write(err("wrong number of arguments for 'get' command"));
        else {
          const res = getLive(args[0]);
          if (res === undefined) {
            connection.write(nullBulkStr());
          } else {
            connection.write(bulk(res.value as string));
          }
        }
      }
      //
      else if (cmd === "rpush" || cmd === "lpush") {
        if (args.length < 2) {
          connection.write(
            err(`wrong number of arguments for '${cmd}' command`),
          );
        } else {
          const entry = store.get(args[0]);
          if (entry !== undefined && !Array.isArray(entry.value)) {
            connection.write(
              err(
                "WRONGTYPE Operation against a key holding the wrong kind of value",
              ),
            );
          } else {
            const list = (entry?.value as string[] | undefined) ?? [];
            if (cmd === "rpush") list.push(...args.slice(1));
            else list.unshift(...args.slice(1).reverse());
            store.set(args[0], {
              value: list,
              expiresAt: entry?.expiresAt ?? null,
            });
            connection.write(simpleInt(list.length));
            serveWaiters(args[0]);
          }
        }
      } else if (cmd === "lrange") {
        if (args.length !== 3) {
          connection.write(
            err("wrong number of arguments for 'lrange' command"),
          );
        } else {
          let start = parseInt(args[1], 10);
          let stop = parseInt(args[2], 10);
          const entry = store.get(args[0]);

          if (Number.isNaN(start) || Number.isNaN(stop)) {
            connection.write(err("value is not an integer or out of range"));
          } else if (entry !== undefined && !Array.isArray(entry.value)) {
            connection.write(
              err(
                "WRONGTYPE Operation against a key holding the wrong kind of value",
              ),
            );
          } else {
            const elements = (entry?.value as string[] | undefined) ?? [];

            if (start < 0) start += elements.length;
            if (stop < 0) stop += elements.length;
            if (start < 0) start = 0;
            if (stop >= elements.length) stop = elements.length - 1;

            if (start > stop) {
              connection.write(respArr([]));
            } else {
              connection.write(respArr(elements.slice(start, stop + 1)));
            }
          }
        }
      } else if (cmd === "llen") {
        if (args.length !== 1)
          connection.write(err("wrong number of arguments for 'llen' command"));
        else {
          const entry = store.get(args[0]);
          if (entry === undefined) connection.write(simpleInt(0));
          else if (!Array.isArray(entry?.value))
            connection.write(
              err(
                "WRONGTYPE Operation against a key holding the wrong kind of value",
              ),
            );
          else connection.write(simpleInt(entry?.value.length));
        }
      } else if (cmd === "lpop") {
        if (args.length > 2)
          connection.write(err("wrong number of arguments for 'lpop' command"));
        else {
          const entry = store.get(args[0]);
          if (entry === undefined || entry.value.length === 0)
            connection.write(nullBulkStr());
          else if (!Array.isArray(entry?.value))
            connection.write(
              err(
                "WRONGTYPE Operation against a key holding the wrong kind of value",
              ),
            );
          else {
            if (args[1]) {
              let param = parseInt(args[1], 10);
              if (param > entry.value.length) param = entry.value.length;
              const res = entry.value.splice(0, param);
              connection.write(respArr(res));
            } else {
              const first = entry.value.shift();
              if (first) connection.write(bulk(first));
            }
          }
        }
      } else if (cmd === "blpop") {
        const timeout = parseFloat(args[1]);
        if (args.length !== 2) {
          connection.write(
            err("wrong number of arguments for 'blpop' command"),
          );
        } else if (Number.isNaN(timeout) || timeout < 0) {
          connection.write(err("timeout is not a number or out of range"));
        } else {
          const key = args[0];
          const entry = store.get(key);

          if (entry !== undefined && !Array.isArray(entry.value)) {
            connection.write(
              err(
                "WRONGTYPE Operation against a key holding the wrong kind of value",
              ),
            );
          } else {
            const list = (entry?.value as string[] | undefined) ?? [];

            if (list.length > 0) {
              const first = list.shift()!;
              if (list.length === 0) store.delete(key);
              connection.write(respArr([key, first]));
            } else {
              const waiter: Waiter = {
                timer: null,
                onValue: (value) => connection.write(respArr([key, value])),
              };

              if (timeout > 0) {
                waiter.timer = setTimeout(() => {
                  removeWaiter(key, waiter);
                  connection.write(nullArr());
                }, timeout * 1000);
              }

              const queue = waiters.get(key) ?? [];
              queue.push(waiter);
              waiters.set(key, queue);

              connection.once("close", () => {
                if (waiter.timer) clearTimeout(waiter.timer);
                removeWaiter(key, waiter);
              });
            }
          }
        }
      } else if (cmd === "type") {
        if (args.length !== 1) {
          connection.write(err("wrong number of arguments for 'type' command"));
        }
        const enrty = getLive(args[0]);

        if (typeof enrty?.value === "string")
          connection.write(simple("string"));
        else if (Array.isArray(enrty?.value)) connection.write(simple("list"));
        else connection.write(simple("none"));
      }
      //
      else {
        connection.write(err(`unknown command '${name}'`));
      }
    }
  });
});
server.listen(6379, "127.0.0.1");
