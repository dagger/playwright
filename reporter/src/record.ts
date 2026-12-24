/**
 * Prints the record of a failed run, from the results.jsonl that results.ts
 * wrote, as text for the module's indexer.
 *
 *   node record.js <results.jsonl>
 *
 * A failed exec leaves no files, only the end of its output, so the test
 * script prints this last. The engine scrubs a secret value from that output
 * only where its bytes appear as they are, so titles and errors are printed
 * raw, never escaped or compressed. Only the table of files and counts is
 * compressed, and every verdict comes from it: cutting a text or leaving one
 * out can't turn a failed file into a passing one.
 *
 *   <<dagger-playwright-record NONCE>>
 *   <<NONCE table>>
 *   base64 gzip of {"/app/x.spec.ts": [planned, passed, failed, unfinished, errors]},
 *     with errors outside any file under ""
 *   <<NONCE test>>         a failed test: file, status and title, a line each
 *   <<NONCE message>>      its errors
 *   <<NONCE error>>        an error outside a test: file (may be empty), message
 *   <<NONCE unfinished>>   a test that started and didn't end: file, title
 *   <<NONCE ended>>        Playwright ended the run; without it, it was cut short
 *   <<dagger-playwright-record-end NONCE>>
 *
 * The nonce is new for every record, so nothing a test prints passes for a
 * part of it.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { gzipSync } from "node:zlib";
import { cut, plain } from "./cut";

// What the table and texts aim to fit in together, the least the texts get,
// and the most the table may take. The engine keeps the last 100 KiB of a
// failed exec's stderr.
const RECORD_LIMIT = 16 << 10;
const TEXT_FLOOR = 4 << 10;
const TABLE_LIMIT = 64 << 10;
// The most and least one failure's text is cut to, a title, and room for the
// lines that go with a text.
const MESSAGE_LIMIT = 4 << 10;
const MESSAGE_FLOOR = 512;
const TITLE_LIMIT = 512;
const HEAD_ROOM = 768;

// --max-failures reports where it stopped as an error of its own, which the
// indexer ignores, so it is not counted here either.
const stoppedEarly = /^Testing stopped early after \d+ maximum allowed failures/;

type Test = {
  file: string;
  title: string;
  ended: boolean;
  outcome: string;
  status: string;
  errors: string[];
};

type Counts = [planned: number, passed: number, failed: number, unfinished: number, errors: number];

// One text to print, with its message cut to at most cap characters.
type Item = { file: string; block: (cap: number) => string };

function main(): void {
  const tests = new Map<string, Test>();
  let ended = false;
  const errors: { file: string; message: string }[] = [];
  const table = new Map<string, Counts>();
  const counts = (file: string): Counts => {
    let c = table.get(file);
    if (!c) {
      c = [0, 0, 0, 0, 0];
      table.set(file, c);
    }
    return c;
  };

  for (const line of fs.readFileSync(process.argv[2], "utf8").split("\n")) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      // Empty, or cut short by a crash.
      continue;
    }
    const file = String(event.file ?? "");
    if (event.type === "plan") {
      for (const [f, n] of Object.entries((event.files ?? {}) as Record<string, number>)) {
        counts(f)[0] += n;
      }
    } else if (event.type === "begin" || event.type === "test") {
      const id = String(event.id);
      const t = tests.get(id) ?? {
        file,
        title: "",
        ended: false,
        outcome: "",
        status: "",
        errors: [],
      };
      tests.set(id, t);
      if (event.type === "test") {
        t.ended = true;
        t.title = plain(String(event.title ?? ""));
        t.outcome = String(event.outcome ?? "");
        t.status = String(event.status ?? "");
        t.errors = Array.isArray(event.errors) ? event.errors.map((e) => plain(String(e))) : [];
      }
    } else if (event.type === "error") {
      const message = plain(String(event.message ?? ""));
      if (file !== "" || !stoppedEarly.test(message)) {
        errors.push({ file, message });
        counts(file)[4]++;
      }
    } else if (event.type === "end") {
      ended = true;
    }
  }

  const nonce = randomBytes(8).toString("hex");
  const mark = (kind: string) => `<<${nonce} ${kind}>>\n`;

  const items: Item[] = [];
  for (const t of tests.values()) {
    const c = counts(t.file);
    if (!t.ended) {
      c[3]++;
      items.push({
        file: t.file,
        block: () => `${mark("unfinished")}${t.file}\n${cut(t.title, TITLE_LIMIT)}\n`,
      });
    } else if (t.outcome === "unexpected") {
      c[2]++;
      items.push({
        file: t.file,
        block: (cap) => {
          const head = `${mark("test")}${t.file}\n${t.status}\n${cut(t.title, TITLE_LIMIT)}\n`;
          const message = t.errors.join("\n");
          return message === "" ? head : `${head}${mark("message")}${cut(message, cap)}\n`;
        },
      });
    } else {
      c[1]++;
    }
  }
  for (const e of errors) {
    items.push({
      file: e.file,
      block: (cap) => `${mark("error")}${e.file}\n${cut(e.message, cap)}\n`,
    });
  }

  const packed = gzipSync(JSON.stringify(Object.fromEntries(table))).toString("base64");
  let body = "";
  if (packed.length > TABLE_LIMIT) {
    body = `${mark("overflow")}${table.size}\n`;
  } else {
    body = `${mark("table")}${packed}\n${ended ? mark("ended") : ""}`;
    const budget = Math.max(TEXT_FLOOR, RECORD_LIMIT - packed.length);
    const share = Math.floor(budget / Math.max(items.length, 1)) - HEAD_ROOM;
    const cap = Math.min(MESSAGE_LIMIT, Math.max(MESSAGE_FLOOR, share));
    // Each file's first failure before any file's second, so every failing
    // file's check has a text to show for as long as they fit.
    const nth = new Map<string, number>();
    const ordered = items
      .map((item) => {
        const n = nth.get(item.file) ?? 0;
        nth.set(item.file, n + 1);
        return { item, n };
      })
      .sort((a, b) => a.n - b.n);
    let used = 0;
    for (const { item } of ordered) {
      const block = item.block(cap);
      const size = Buffer.byteLength(block, "utf8");
      if (used + size <= budget) {
        body += block;
        used += size;
      }
    }
  }
  // The newline ends whatever Playwright left on its last line.
  process.stdout.write(
    `\n<<dagger-playwright-record ${nonce}>>\n${body}<<dagger-playwright-record-end ${nonce}>>\n`,
  );
}

main();
