/**
 * Reads the records of one project's shared Playwright run and writes one
 * bounded result per selected test file: an empty file when it passed, else
 * the failure its check raises.
 *
 *   bun indexer.ts <selection.json> <output dir>
 *
 * selection.json holds the selected files, in the order their checks rank
 * them, and the runs (containers) that ran them:
 *
 *   {"config": "web/playwright.config.ts",
 *    "files": [{"key": "tests/a.spec.ts", "path": "/app/web/tests/a.spec.ts"}],
 *    "runs": [{"dir": "/in/0", "label": "shard 1/2", "keys": ["tests/a.spec.ts"]}]}
 *
 * A run's directory holds stdout, stderr and exit, and results.jsonl (written
 * by results.ts) when the run passed. A failed run has no results.jsonl; its
 * stderr ends with the record record.ts printed of it. A run that never got to
 * its tests, because the install failed, holds only why, in failure. The
 * result for files[i] is written to <output dir>/<i>, so file names never
 * become paths.
 *
 * Run with bun (or a Node that strips types); it uses only the standard
 * library, so it needs no install.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { gunzipSync } from "node:zlib";

// Last bytes kept of each output stream, and the most a result may hold.
const TAIL_LIMIT = 32 << 10;
// Enough to hold everything the engine keeps of a failed exec's stderr, whose
// end is the run's record.
const RECORD_TAIL_LIMIT = 256 << 10;
const RESULT_LIMIT = 96 << 10;

type Selected = { key: string; path: string };
type RunSpec = { dir: string; label: string; keys: string[] };
type Selection = { config: string; files: Selected[]; runs: RunSpec[] };

type TestRecord = {
  file: string;
  title: string;
  begun: boolean;
  ended: boolean;
  outcome: string;
  status: string;
  errors: string[];
  // How many tests this stands for: a record gives passing tests, and failing
  // ones whose texts did not fit, as counts.
  count?: number;
};

type Run = {
  spec: RunSpec;
  exit: number | null;
  report: boolean;
  // Whether Playwright ended the run, rather than being cut short.
  ended: boolean;
  plan: Map<string, number>;
  tests: Map<string, TestRecord>;
  errors: { file: string; message: string }[];
  output: string;
  // Why the record of a failed run can't be read, or "".
  problem: string;
  // Why no test ran at all, or "".
  failure: string;
};

// --max-failures reports where it stopped as an error of its own; the
// failures that stopped it are reported on their files.
const stoppedEarly = /^Testing stopped early after \d+ maximum allowed failures/;

const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

function clean(text: string): string {
  return text.replace(ansi, "");
}

// The last limit bytes of a file, read without loading the rest.
function tail(file: string, limit = TAIL_LIMIT): string {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return "";
  }
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, limit);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const text = clean(buffer.toString("utf8"));
    return size > limit ? `[earlier output omitted]\n${text}` : text;
  } finally {
    fs.closeSync(fd);
  }
}

async function readRun(spec: RunSpec): Promise<Run> {
  const run: Run = {
    spec,
    exit: null,
    report: false,
    ended: false,
    plan: new Map(),
    tests: new Map(),
    errors: [],
    output: "",
    problem: "",
    failure: "",
  };
  const failure = path.join(spec.dir, "failure");
  if (fs.existsSync(failure)) {
    run.failure = fs.readFileSync(failure, "utf8");
    return run;
  }
  try {
    const code = Number.parseInt(fs.readFileSync(path.join(spec.dir, "exit"), "utf8").trim(), 10);
    run.exit = Number.isNaN(code) ? null : code;
  } catch {
    run.exit = null;
  }
  const report = path.join(spec.dir, "results.jsonl");
  const passed = fs.existsSync(report);
  const out = tail(path.join(spec.dir, "stdout")).trim();
  let err = tail(path.join(spec.dir, "stderr"), passed ? TAIL_LIMIT : RECORD_TAIL_LIMIT).trim();
  if (!passed) {
    err = readRecord(run, err);
  }
  run.output = [out, err].filter((s) => s !== "").join("\n");
  if (!passed) {
    return run;
  }
  run.report = true;
  const lines = readline.createInterface({
    input: fs.createReadStream(report),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (line.trim() === "") {
      continue;
    }
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      // A line cut short by a crash.
      continue;
    }
    const file = typeof event.file === "string" ? event.file : "";
    switch (event.type) {
      case "plan":
        for (const [f, n] of Object.entries((event.files ?? {}) as Record<string, number>)) {
          run.plan.set(f, (run.plan.get(f) ?? 0) + n);
        }
        break;
      case "begin": {
        const t = record(run, String(event.id), file);
        t.begun = true;
        break;
      }
      case "test": {
        const t = record(run, String(event.id), file);
        t.begun = true;
        t.ended = true;
        t.title = String(event.title ?? "");
        t.outcome = String(event.outcome ?? "");
        t.status = String(event.status ?? "");
        t.errors = Array.isArray(event.errors) ? event.errors.map((e) => clean(String(e))) : [];
        break;
      }
      case "error":
        run.errors.push({ file, message: clean(String(event.message ?? "")) });
        break;
      case "end":
        run.ended = true;
        break;
    }
  }
  return run;
}

// Reads the record at the end of a failed run's stderr into run, and returns
// the stderr without it. record.ts describes the format.
function readRecord(run: Run, stderr: string): string {
  const output = (text: string) => (text.length > TAIL_LIMIT ? text.slice(-TAIL_LIMIT) : text);
  const footers = [...stderr.matchAll(/^<<dagger-playwright-record-end ([0-9a-f]+)>>$/gm)];
  const footer = footers.at(-1);
  if (!footer) {
    // The results reporter never ran.
    return output(stderr);
  }
  const nonce = footer[1];
  const header = `<<dagger-playwright-record ${nonce}>>\n`;
  const start = stderr.lastIndexOf(header, footer.index);
  if (start < 0) {
    run.problem = "the record of which tests failed was lost";
    return output(stderr);
  }
  try {
    addRecord(run, nonce, stderr.slice(start + header.length, footer.index));
  } catch {
    run.problem = "the record of which tests failed could not be read";
  }
  return output(`${stderr.slice(0, start)}${stderr.slice(footer.index + footer[0].length)}`.trim());
}

function addRecord(run: Run, nonce: string, body: string): void {
  // ["", kind, text, kind, text, …]
  const parts = body.split(new RegExp(`^<<${nonce} (\\w+)>>\n`, "m"));
  let table: Record<string, [number, number, number, number, number]> | undefined;
  const failures = new Map<string, TestRecord[]>();
  const unfinished = new Map<string, TestRecord[]>();
  const errors = new Map<string, string[]>();
  const add = <T>(map: Map<string, T[]>, file: string, value: T) => {
    const list = map.get(file) ?? [];
    list.push(value);
    map.set(file, list);
  };
  let last: TestRecord | undefined;
  for (let i = 1; i < parts.length; i += 2) {
    const text = parts[i + 1].replace(/\n$/, "");
    const [first, ...rest] = text.split("\n");
    const test = (status: string, title: string): TestRecord => ({
      file: first,
      title,
      begun: true,
      ended: true,
      outcome: "unexpected",
      status,
      errors: [],
    });
    switch (parts[i]) {
      case "table":
        table = JSON.parse(gunzipSync(Buffer.from(first, "base64")).toString("utf8"));
        break;
      case "test":
        last = test(rest[0] ?? "", rest.slice(1).join("\n"));
        add(failures, first, last);
        break;
      case "message":
        last?.errors.push(text);
        break;
      case "unfinished":
        add(unfinished, first, { ...test("", rest.join("\n")), ended: false });
        break;
      case "ended":
        run.ended = true;
        break;
      case "error":
        add(errors, first, rest.join("\n"));
        break;
      case "overflow":
        run.problem = `the run has too many test files (${first}) for its record`;
        return;
    }
  }
  if (!table) {
    throw new Error("no table");
  }

  run.report = true;
  let n = 0;
  const keep = (t: TestRecord) => run.tests.set(String(n++), t);
  for (const [file, [planned, passed, failed, open, errorCount]] of Object.entries(table)) {
    if (planned > 0) {
      run.plan.set(file, planned);
    }
    const counted = { file, title: "", begun: true, status: "", errors: [] };
    if (passed > 0) {
      keep({ ...counted, ended: true, outcome: "expected", count: passed });
    }
    const texts = failures.get(file) ?? [];
    texts.forEach(keep);
    if (failed > texts.length) {
      keep({ ...counted, ended: true, outcome: "unexpected", count: failed - texts.length });
    }
    const openTexts = unfinished.get(file) ?? [];
    openTexts.forEach(keep);
    if (open > openTexts.length) {
      keep({ ...counted, ended: false, outcome: "", count: open - openTexts.length });
    }
    const messages = errors.get(file) ?? [];
    for (const message of messages) {
      run.errors.push({ file, message });
    }
    if (errorCount > messages.length) {
      const more = errorCount - messages.length;
      run.errors.push({ file, message: `${more} more error(s) did not fit in this run's record` });
    }
  }
}

function record(run: Run, id: string, file: string): TestRecord {
  let t = run.tests.get(id);
  if (!t) {
    t = { file, title: "", begun: false, ended: false, outcome: "", status: "", errors: [] };
    run.tests.set(id, t);
  }
  return t;
}

function failed(t: TestRecord): boolean {
  return t.ended && t.outcome === "unexpected";
}

function describe(t: TestRecord): string {
  if (t.count !== undefined) {
    return `✘ ${t.count} more failed test(s), whose errors did not fit in this run's record`;
  }
  const errors = t.errors.length > 0 ? `\n${t.errors.join("\n")}` : "";
  return `✘ ${t.title} (${t.status})${errors}`;
}

function exitText(run: Run): string {
  return run.exit === null ? "no exit status" : `exit ${run.exit}`;
}

function withOutput(header: string, run: Run, shown = ""): string {
  if (run.output === "" || (shown !== "" && run.output.includes(shown.trim()))) {
    return header;
  }
  return `${header}\n${run.output}`;
}

function cap(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= RESULT_LIMIT) {
    return text;
  }
  return `${Buffer.from(text, "utf8").subarray(0, RESULT_LIMIT).toString("utf8")}\n[remaining diagnostics omitted]\n`;
}

async function main(): Promise<void> {
  const [selectionPath, outDir] = process.argv.slice(2);
  if (!selectionPath || !outDir) {
    throw new Error("usage: indexer <selection.json> <output dir>");
  }
  const selection = JSON.parse(fs.readFileSync(selectionPath, "utf8")) as Selection;
  const rankOf = new Map<string, number>();
  selection.files.forEach((f, i) => {
    if (rankOf.has(f.key)) {
      throw new Error(`duplicate selected file ${f.key}`);
    }
    rankOf.set(f.key, i);
  });
  // The selected file a test file (an absolute path) belongs to.
  const rankOfPath = new Map<string, number>();
  selection.files.forEach((f, i) => {
    rankOfPath.set(f.path, i);
  });
  const owner = (file: string): number | undefined => rankOfPath.get(file);
  // Playwright stops before reporting when it can't load the config.
  const config =
    selection.config === "" ? "no playwright.config found" : `config ${selection.config}`;

  type Verdict = {
    covered: boolean;
    // Whether a covering run left a report to judge the file by.
    reported: boolean;
    global: string[];
    own: string[];
    failures: number;
    planned: number;
    unfinished: string[];
    missing: string[];
    // Selected files whose load errors stopped a covering run before it
    // planned any test: Playwright runs nothing when a file fails to load.
    aborted: string[];
  };
  const verdicts: Verdict[] = selection.files.map(() => ({
    covered: false,
    reported: false,
    global: [],
    own: [],
    failures: 0,
    planned: 0,
    unfinished: [],
    missing: [],
    aborted: [],
  }));

  // Failures of the runs themselves, for a caller with no files to blame.
  const runFailures: string[] = [];
  for (const spec of selection.runs) {
    const run = await readRun(spec);
    const ranks = spec.keys.map((k) => {
      const r = rankOf.get(k);
      if (r === undefined) {
        throw new Error(`run ${spec.label} covers unselected file ${k}`);
      }
      return r;
    });

    // Failures in this run, by the selected file they belong to.
    const own = new Map<number, { texts: string[]; count: number }>();
    const outside: string[] = [];
    const general: string[] = [];
    const addOwn = (rank: number, text: string, count = 1) => {
      const failures = own.get(rank) ?? { texts: [], count: 0 };
      failures.texts.push(text);
      failures.count += count;
      own.set(rank, failures);
    };
    for (const t of run.tests.values()) {
      if (!failed(t)) {
        continue;
      }
      const rank = owner(t.file);
      if (rank === undefined) {
        outside.push(`${t.file}:\n${describe(t)}`);
      } else {
        addOwn(rank, describe(t), t.count);
      }
    }
    for (const e of run.errors) {
      const rank = e.file === "" ? undefined : owner(e.file);
      if (rank !== undefined) {
        addOwn(rank, e.message);
      } else if (e.file !== "") {
        outside.push(`${e.file}:\n${e.message}`);
      } else if (!stoppedEarly.test(e.message)) {
        general.push(e.message);
      }
    }

    // A failure that belongs to no selected file fails every file the run
    // covers, and so does a failed run with nothing to attribute.
    const exit = exitText(run);
    let global = "";
    if (run.failure !== "") {
      global = run.failure;
    } else if (run.problem !== "") {
      global = withOutput(
        `playwright test failed (${spec.label}, ${exit}), and ${run.problem}, so every file of the run fails`,
        run,
      );
    } else if (outside.length > 0) {
      global = withOutput(
        `failures outside the selected test files (${spec.label}, ${exit}):\n${outside.join("\n")}`,
        run,
      );
    } else if (general.length > 0) {
      global = withOutput(
        `Playwright failed outside any test (${spec.label}, ${exit}):\n${general.join("\n")}`,
        run,
        general[0],
      );
    } else if (!run.report && run.exit !== 0) {
      global = withOutput(
        `playwright test failed (${spec.label}, ${exit}) before reporting any test; ${config}`,
        run,
      );
    } else if (run.exit !== 0 && own.size === 0) {
      global = withOutput(
        `playwright test failed (${spec.label}, ${exit}) with no failing test`,
        run,
      );
    }

    if (global !== "") {
      runFailures.push(global);
    }
    for (const rank of ranks) {
      const v = verdicts[rank];
      v.covered = true;
      if (global !== "") {
        v.global.push(global);
        continue;
      }
      if (!run.report) {
        // The results reporter never ran (a --reporter in args replaces it)
        // and the run passed: there is nothing to attribute.
        continue;
      }
      v.reported = true;
      v.own.push(...(own.get(rank)?.texts ?? []));
      v.failures += own.get(rank)?.count ?? 0;
      if (run.plan.size === 0 && !own.has(rank)) {
        v.aborted.push(...[...own.keys()].map((r) => selection.files[r].key));
      }
      let planned = 0;
      for (const [file, n] of run.plan) {
        if (owner(file) === rank) {
          planned += n;
        }
      }
      let seen = 0;
      for (const t of run.tests.values()) {
        if (owner(t.file) !== rank) {
          continue;
        }
        seen += t.count ?? 1;
        if (!t.ended) {
          v.unfinished.push(t.title || t.file);
        }
      }
      v.planned += planned;
      // Tests that never started after a failure attributed to a selected
      // file (--max-failures) are not blamed for it. A run Playwright didn't
      // end was cut short instead, so nothing was left out on purpose.
      if (planned > seen && (own.size === 0 || !run.ended)) {
        v.missing.push(
          withOutput(
            `${planned - seen} planned test(s) never started (${spec.label}, ${exit})`,
            run,
          ),
        );
      }
    }
  }

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "all"), cap(runFailures.join("\n")));
  selection.files.forEach((_file, i) => {
    const v = verdicts[i];
    let result = "";
    if (!v.covered) {
      result = "no run covered this file";
    } else if (v.global.length > 0) {
      result = [...new Set(v.global)].join("\n");
    } else if (v.own.length > 0) {
      result = `${v.failures === 1 ? "1 failure" : `${v.failures} failures`}:\n${v.own.join("\n")}`;
    } else if (v.unfinished.length > 0) {
      result = `tests did not finish: ${v.unfinished.join(", ")}`;
    } else if (v.missing.length > 0) {
      result = v.missing.join("\n");
    } else if (v.aborted.length > 0) {
      result = `did not run: Playwright ran no test because ${[...new Set(v.aborted)].join(", ")} failed to load`;
    } else if (v.reported && v.planned === 0) {
      result = "did not run: Playwright passed without running any test from this file";
    }
    fs.writeFileSync(path.join(outDir, String(i)), cap(result));
  });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
