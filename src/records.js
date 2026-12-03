import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { baseNameOf } from "./match.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("sql.js");
const wasmPath = require.resolve("sql.js/dist/sql-wasm.wasm");
const SQL = await initSqlJs({ locateFile: () => wasmPath });

const REPORT_KINDS = {
  "일일 업무 보고": "daily",
  "일일 마감 보고": "close",
  "업무 보고 정정": "correction-daily",
  "업무 마감 정정": "correction-close",
};

const SCHEMA = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS person (
  id INTEGER PRIMARY KEY,
  guild_id TEXT NOT NULL,
  name TEXT NOT NULL,
  job TEXT NOT NULL DEFAULT '',
  cohort TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  nickname TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE (guild_id, job, cohort, name, phone)
);
CREATE TABLE IF NOT EXISTS work_log (
  id INTEGER PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES person(id),
  reported_at TEXT NOT NULL,
  report_type TEXT NOT NULL,
  content TEXT NOT NULL,
  work_date TEXT NOT NULL,
  clock_time TEXT,
  message_url TEXT,
  report_date TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS work_hours (
  id INTEGER PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES person(id),
  work_date TEXT NOT NULL,
  clock_in TEXT,
  clock_out TEXT,
  minutes INTEGER,
  judged_at TEXT,
  corrected INTEGER NOT NULL DEFAULT 0,
  UNIQUE (person_id, work_date)
);
`;

export function normalizePhone(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits;
}

export function cohortNumber(value) {
  const matches = String(value ?? "").match(/\d+/g);
  if (!matches) {
    return null;
  }
  return Number(matches[matches.length - 1]);
}

export function activeCohortNumber(people) {
  const numbers = people.map((person) => cohortNumber(person.cohort)).filter((number) => number != null);
  if (numbers.length === 0) {
    return null;
  }
  return Math.max(...numbers);
}

export function letterFromIndex(index) {
  let n = index + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters || "A";
}

export function letterIndex(nickname, baseName) {
  if (!String(nickname).startsWith(baseName)) {
    return null;
  }
  const suffix = String(nickname).slice(baseName.length);
  if (!/^[A-Z]+$/.test(suffix)) {
    return null;
  }
  let value = 0;
  for (const char of suffix) {
    value = value * 26 + (char.charCodeAt(0) - 64);
  }
  return value - 1;
}

export function nextNickname(baseName, nicknames) {
  let maxIndex = -1;
  for (const nickname of nicknames) {
    const index = letterIndex(nickname, baseName);
    if (index != null && index > maxIndex) {
      maxIndex = index;
    }
  }
  return `${baseName}${letterFromIndex(maxIndex + 1)}`;
}

export function reportKind(label) {
  return REPORT_KINDS[label] ?? null;
}

export function workDateFromReport(reportDate) {
  const match = String(reportDate ?? "").match(/^(\d{4})[.-](\d{2})[.-](\d{2})/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

export function parseClock(value) {
  const match = String(value ?? "").trim().match(/^(\d{2}):(\d{2})$/);
  if (!match) {
    return null;
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) {
    return null;
  }
  return hour * 60 + minute;
}

export function workMinutes(clockIn, clockOut) {
  const start = parseClock(clockIn);
  const end = parseClock(clockOut);
  if (start == null || end == null || end < start) {
    return null;
  }
  return end - start;
}

export function weekRange(workDate) {
  const match = String(workDate ?? "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    return null;
  }
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  const weekday = date.getUTCDay();
  const mondayOffset = weekday === 0 ? -6 : 1 - weekday;
  const monday = new Date(date);
  monday.setUTCDate(date.getUTCDate() + mondayOffset);
  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);
  const format = (value) => {
    const year = value.getUTCFullYear();
    const month = String(value.getUTCMonth() + 1).padStart(2, "0");
    const day = String(value.getUTCDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  };
  return { start: format(monday), end: format(sunday) };
}

export function formatWorkMinutes(minutes) {
  if (minutes == null || !Number.isFinite(Number(minutes)) || Number(minutes) < 0) {
    return "-";
  }
  const value = Math.round(Number(minutes));
  const hours = Math.floor(value / 60);
  const rest = value % 60;
  return `${hours}:${String(rest).padStart(2, "0")}`;
}

export function formatWeekHours(minutes) {
  const value =
    minutes == null || !Number.isFinite(Number(minutes)) || Number(minutes) < 0 ? 0 : Math.round(Number(minutes));
  const hours = Math.floor(value / 60);
  const rest = value % 60;
  return `${String(hours).padStart(2, "0")}시 ${String(rest).padStart(2, "0")}분`;
}

export function nextWorkHours(current, { kind, time, judgedAt }) {
  const clock = parseClock(time) == null ? null : String(time).trim();
  if (!clock) {
    return current ?? null;
  }
  const row = {
    clockIn: current?.clockIn ?? null,
    clockOut: current?.clockOut ?? null,
    judgedAt: judgedAt || current?.judgedAt || null,
    corrected: Boolean(current?.corrected),
  };
  if (kind === "daily") {
    row.clockIn = clock;
  } else if (kind === "close") {
    row.clockOut = clock;
  } else if (kind === "correction-daily") {
    row.clockIn = clock;
    row.corrected = true;
  } else if (kind === "correction-close") {
    row.clockOut = clock;
    row.corrected = true;
  } else {
    return current ?? null;
  }
  row.minutes = workMinutes(row.clockIn, row.clockOut);
  return row;
}

function hoursKey(row) {
  return [String(row.name ?? "").trim().toLowerCase(), String(row.job ?? "").trim(), String(row.cohort ?? "").trim()].join(
    "\u0000",
  );
}

export function applyStoredHours(people, rows, weekRows = []) {
  const byName = new Map(rows.map((row) => [hoursKey(row), row]));
  const byWeek = new Map(weekRows.map((row) => [hoursKey(row), row.minutes]));
  return people.map((person) => {
    const key = hoursKey(person);
    const stored = byName.get(key);
    const weekHours = formatWeekHours(byWeek.has(key) ? byWeek.get(key) : null);
    if (!stored) {
      return { ...person, hours: "-", weekHours };
    }
    const hours = formatWorkMinutes(stored.minutes);
    if (person.absent) {
      return { ...person, hours, weekHours };
    }
    const clockIn = stored.clockIn || "-";
    const clockOut = stored.clockOut || "-";
    let status = person.status;
    if (stored.clockOut) {
      status = "퇴근";
    } else if (stored.clockIn) {
      status = "근무중";
    }
    return {
      ...person,
      status,
      clockIn,
      clockOut,
      judgedAt: stored.judgedAt || person.judgedAt || "-",
      corrected: Boolean(stored.corrected),
      hours,
      weekHours,
    };
  });
}

const ACTIVE_FLAG = { 활성: 1, 비활성: 0, 1: 1, 0: 0 };
const CORRECTED_FLAG = { 정정: 1, "-": 0, 1: 1, 0: 0 };

const TABLE_LIST = {
  person: {
    label: "person 수강생",
    columns: ["닉네임", "이름", "직무", "회차", "전화번호", "상태"],
    select: "nickname, name, job, cohort, phone, active",
    from: "person",
    where: "guild_id = ?",
    order: "id",
    filters: [
      { names: ["닉네임", "nickname"], sql: "nickname" },
      { names: ["이름", "name"], sql: "name" },
      { names: ["직무", "job"], sql: "job" },
      { names: ["회차", "cohort"], sql: "cohort" },
      { names: ["전화번호", "phone"], sql: "phone", phone: true },
      { names: ["상태", "active"], sql: "active", flag: ACTIVE_FLAG },
    ],
    cells(row) {
      return [
        row.nickname || "-",
        row.name || "-",
        row.job || "-",
        row.cohort || "-",
        row.phone || "-",
        row.active ? "활성" : "비활성",
      ];
    },
  },
  work_log: {
    label: "work_log 근무로그",
    columns: ["닉네임", "종류", "근무일", "시각", "내용"],
    select: `COALESCE(NULLIF(person.nickname, ''), person.name) AS nickname,
            work_log.report_type AS reportType, work_log.work_date AS workDate,
            work_log.clock_time AS clockTime, work_log.content AS content`,
    from: "work_log JOIN person ON person.id = work_log.person_id",
    where: "person.guild_id = ?",
    order: "work_log.id",
    filters: [
      { names: ["닉네임", "nickname"], sql: "COALESCE(NULLIF(person.nickname, ''), person.name)" },
      { names: ["종류", "report_type"], sql: "work_log.report_type" },
      { names: ["근무일", "work_date"], sql: "work_log.work_date" },
      { names: ["시각", "clock_time"], sql: "work_log.clock_time" },
      { names: ["내용", "content"], sql: "work_log.content", contains: true },
    ],
    cells(row) {
      const content = String(row.content ?? "").replace(/\s+/g, " ").slice(0, 40);
      return [row.nickname || "-", row.reportType || "-", row.workDate || "-", row.clockTime || "-", content || "-"];
    },
  },
  work_hours: {
    label: "work_hours 합산시간",
    columns: ["닉네임", "근무일", "출근", "마감", "분", "정정"],
    select: `COALESCE(NULLIF(person.nickname, ''), person.name) AS nickname,
            work_hours.work_date AS workDate, work_hours.clock_in AS clockIn, work_hours.clock_out AS clockOut,
            work_hours.minutes AS minutes, work_hours.corrected AS corrected`,
    from: "work_hours JOIN person ON person.id = work_hours.person_id",
    where: "person.guild_id = ?",
    order: "work_hours.id",
    filters: [
      { names: ["닉네임", "nickname"], sql: "COALESCE(NULLIF(person.nickname, ''), person.name)" },
      { names: ["근무일", "work_date"], sql: "work_hours.work_date" },
      { names: ["출근", "clock_in"], sql: "work_hours.clock_in" },
      { names: ["마감", "clock_out"], sql: "work_hours.clock_out" },
      { names: ["분", "minutes"], sql: "work_hours.minutes" },
      { names: ["정정", "corrected"], sql: "work_hours.corrected", flag: CORRECTED_FLAG },
    ],
    cells(row) {
      return [
        row.nickname || "-",
        row.workDate || "-",
        row.clockIn || "-",
        row.clockOut || "-",
        row.minutes == null ? "-" : String(row.minutes),
        row.corrected ? "정정" : "-",
      ];
    },
  },
};

const QUERY_EXAMPLE = "(닉네임=송준호A 또는 닉네임=송준호B) 그리고 회차=1기";

export function parseTableQuery(input) {
  const text = String(input ?? "").trim();
  if (!text) {
    return { tree: null };
  }
  const tokenized = tokenizeQuery(text);
  if (tokenized.error) {
    return tokenized;
  }
  const parsed = parseQueryExpr(tokenized.tokens);
  if (parsed.error) {
    return parsed;
  }
  if (tokenized.tokens.length > 0) {
    return { error: `조건은 컬럼=값 입니다. 예: ${QUERY_EXAMPLE}` };
  }
  return { tree: parsed };
}

function tokenizeQuery(text) {
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    if (/\s/.test(text[index])) {
      index += 1;
      continue;
    }
    if (text[index] === "(" || text[index] === ")") {
      tokens.push({ type: text[index] });
      index += 1;
      continue;
    }
    if (text[index] === "," || text[index] === "，") {
      tokens.push({ type: "and" });
      index += 1;
      continue;
    }
    const rest = text.slice(index);
    const found = rest.match(/^(또는|OR|or|그리고|AND|and)(?=\s|\(|\)|,|，|$)/);
    if (found) {
      tokens.push({ type: found[1] === "또는" || found[1].toLowerCase() === "or" ? "or" : "and" });
      index += found[1].length;
      continue;
    }
    const end = nextQueryBoundary(text, index);
    const piece = text.slice(index, end).trim();
    const eq = piece.indexOf("=");
    const column = piece.slice(0, eq).trim();
    const value = piece.slice(eq + 1).trim();
    if (eq <= 0 || !column || !value) {
      return { error: `조건은 컬럼=값 입니다. 예: ${QUERY_EXAMPLE}` };
    }
    tokens.push({ type: "cmp", column, value });
    index = end;
  }
  return { tokens };
}

function nextQueryBoundary(text, start) {
  const markers = [" 그리고", " 또는", " AND", " and", " OR", " or", ",", "，", "(", ")"];
  let end = text.length;
  for (const marker of markers) {
    const at = text.indexOf(marker, start);
    if (at !== -1 && at < end) {
      end = at;
    }
  }
  return end;
}

function parseQueryExpr(tokens) {
  let left = parseQueryTerm(tokens);
  if (left?.error) {
    return left;
  }
  while (tokens[0]?.type === "or") {
    tokens.shift();
    const right = parseQueryTerm(tokens);
    if (right?.error) {
      return right;
    }
    left = { type: "or", left, right };
  }
  return left;
}

function parseQueryTerm(tokens) {
  let left = parseQueryFactor(tokens);
  if (left?.error) {
    return left;
  }
  while (tokens[0]?.type === "and") {
    tokens.shift();
    const right = parseQueryFactor(tokens);
    if (right?.error) {
      return right;
    }
    left = { type: "and", left, right };
  }
  return left;
}

function parseQueryFactor(tokens) {
  if (!tokens.length) {
    return { error: `조건이 비어 있습니다. 예: ${QUERY_EXAMPLE}` };
  }
  if (tokens[0].type === "(") {
    tokens.shift();
    const inner = parseQueryExpr(tokens);
    if (inner?.error) {
      return inner;
    }
    if (tokens.shift()?.type !== ")") {
      return { error: "괄호가 닫히지 않았습니다." };
    }
    return inner;
  }
  if (tokens[0].type !== "cmp") {
    return { error: `조건은 컬럼=값 입니다. 예: ${QUERY_EXAMPLE}` };
  }
  return tokens.shift();
}

function likePattern(value) {
  return `%${String(value).replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

export function tableQueryClauses(spec, input) {
  const parsed = parseTableQuery(input);
  if (parsed.error) {
    return parsed;
  }
  if (!parsed.tree) {
    return { clause: "", params: [] };
  }
  const params = [];
  const compiled = compileQuery(parsed.tree, spec, params);
  if (compiled.error) {
    return compiled;
  }
  return { clause: compiled.sql, params };
}

function compileQuery(node, spec, params) {
  if (node.type === "cmp") {
    return comparisonSql(spec, node, params);
  }
  const left = compileQuery(node.left, spec, params);
  if (left.error) {
    return left;
  }
  const right = compileQuery(node.right, spec, params);
  if (right.error) {
    return right;
  }
  return { sql: `(${left.sql} ${node.type === "or" ? "OR" : "AND"} ${right.sql})` };
}

function comparisonSql(spec, item, params) {
  const column = spec.filters.find((filter) => filter.names.includes(item.column));
  if (!column) {
    return { error: `${item.column} 칸은 없습니다. 쓸 수 있는 칸: ${spec.filters.map((filter) => filter.names[0]).join(", ")}` };
  }
  if (column.flag) {
    if (!(item.value in column.flag)) {
      return { error: `${column.names[0]}은 ${Object.keys(column.flag).slice(0, 2).join(", ")} 중 하나입니다.` };
    }
    params.push(column.flag[item.value]);
    return { sql: `${column.sql} = ?` };
  }
  if (column.phone) {
    params.push(normalizePhone(item.value));
    return { sql: `${column.sql} = ?` };
  }
  if (column.contains) {
    params.push(likePattern(item.value));
    return { sql: `${column.sql} LIKE ? ESCAPE '\\'` };
  }
  params.push(item.value);
  return { sql: `${column.sql} = ?` };
}

export function openRecords(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = fs.existsSync(filePath) ? new SQL.Database(fs.readFileSync(filePath)) : new SQL.Database();
  db.exec(SCHEMA);
  migratePerson();

  function save() {
    fs.writeFileSync(filePath, Buffer.from(db.export()));
  }

  function selectRows(sql, params = []) {
    const stmt = db.prepare(sql);
    stmt.bind(params);
    const result = [];
    while (stmt.step()) {
      result.push(stmt.getAsObject());
    }
    stmt.free();
    return result;
  }

  function run(sql, params = []) {
    db.run(sql, params);
  }

  function transaction(work) {
    run("BEGIN");
    try {
      const result = work();
      run("COMMIT");
      save();
      return result;
    } catch (error) {
      run("ROLLBACK");
      throw error;
    }
  }

  function migratePerson() {
    const columns = new Set(selectRows("PRAGMA table_info(person)").map((column) => column.name));
    if (columns.has("phone") && columns.has("nickname") && columns.has("cohort")) {
      return;
    }
    run("PRAGMA foreign_keys = OFF");
    run(`CREATE TABLE person_next (
      id INTEGER PRIMARY KEY,
      guild_id TEXT NOT NULL,
      name TEXT NOT NULL,
      job TEXT NOT NULL DEFAULT '',
      cohort TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      nickname TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      UNIQUE (guild_id, job, cohort, name, phone)
    )`);
    run(`INSERT INTO person_next (id, guild_id, name, job, cohort, phone, nickname, active)
         SELECT id, guild_id, name, job, '', 'legacy:' || id, name, active FROM person`);
    run("DROP TABLE person");
    run("ALTER TABLE person_next RENAME TO person");
    run("PRAGMA foreign_keys = ON");
  }

  function personKey(person) {
    return [person.job, person.cohort, person.name, person.phone].join("\u0000");
  }

  function displayName(row) {
    return row.nickname || row.name;
  }

  function oneNewestCohort(rows) {
    const cohort = activeCohortNumber(rows);
    if (cohort == null) {
      return null;
    }
    const matches = rows.filter((row) => cohortNumber(row.cohort) === cohort);
    return matches.length === 1 ? matches[0] : null;
  }

  function findPersonRow(guildId, { nickname, job }) {
    const wanted = String(nickname ?? "").trim();
    const wantedJob = String(job ?? "").trim();
    if (!wanted || !wantedJob) {
      return null;
    }
    const rows = selectRows("SELECT * FROM person WHERE guild_id = ? AND job = ?", [guildId, wantedJob]);
    const active = rows.filter((row) => Number(row.active) === 1);
    const exact = active.filter((row) => row.nickname === wanted);
    if (exact.length > 0) {
      return oneNewestCohort(exact);
    }
    const base = baseNameOf(wanted);
    const letter = wanted.slice(base.length);
    if (!letter || wanted === base) {
      return null;
    }
    const hidden = active.filter((row) => {
      if (row.name !== base || row.nickname !== row.name) {
        return false;
      }
      const group = rows.filter((peer) => peer.cohort === row.cohort && peer.name === row.name);
      if (group.filter((peer) => Number(peer.active) === 1).length !== 1) {
        return false;
      }
      const ordered = [...group].sort((left, right) => Number(left.id) - Number(right.id));
      const index = ordered.findIndex((peer) => peer.id === row.id);
      return letterFromIndex(index) === letter;
    });
    return oneNewestCohort(hidden);
  }

  function assignNicknames(rows) {
    const groups = new Map();
    for (const row of rows) {
      const key = [row.job, row.cohort, row.name].join("\u0000");
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }
    for (const list of groups.values()) {
      const duplicated = list.filter((row) => Number(row.active) === 1).length >= 2;
      const ordered = [...list].sort((left, right) => Number(left.id) - Number(right.id));
      ordered.forEach((row, index) => {
        const nickname = duplicated ? `${row.name}${letterFromIndex(index)}` : row.name;
        if (row.nickname === nickname) {
          return;
        }
        run("UPDATE person SET nickname = ? WHERE id = ?", [nickname, row.id]);
        row.nickname = nickname;
      });
    }
  }

  function weekMinutesFor(personId, workDate) {
    const range = weekRange(workDate);
    if (!range) {
      return null;
    }
    const row = selectRows(
      `SELECT SUM(minutes) AS minutes FROM work_hours
       WHERE person_id = ? AND work_date >= ? AND work_date <= ? AND minutes IS NOT NULL`,
      [personId, range.start, range.end],
    )[0];
    return row?.minutes == null ? null : Number(row.minutes);
  }

  function hoursRow(row) {
    if (!row) {
      return null;
    }
    return {
      name: row.name,
      job: row.job ?? "",
      cohort: row.cohort ?? "",
      clockIn: row.clockIn ?? null,
      clockOut: row.clockOut ?? null,
      minutes: row.minutes == null ? null : Number(row.minutes),
      judgedAt: row.judgedAt ?? null,
      corrected: Boolean(row.corrected),
    };
  }

  save();

  return {
    syncRosterPeople(guildId, people) {
      return transaction(() => {
        const existing = selectRows("SELECT * FROM person WHERE guild_id = ?", [guildId]);
        const seen = new Set();
        const matched = [];
        for (const person of people) {
          const name = String(person.name ?? "").trim();
          const job = String(person.job ?? "").trim();
          const cohort = String(person.cohort ?? "").trim();
          const phone = normalizePhone(person.phone);
          if (!name || !job || !cohort || !phone) {
            continue;
          }
          const key = personKey({ job, cohort, name, phone });
          if (seen.has(key)) {
            continue;
          }
          seen.add(key);
          const current = existing.find(
            (row) => row.job === job && row.cohort === cohort && row.name === name && row.phone === phone,
          );
          if (current) {
            run("UPDATE person SET active = 1 WHERE id = ?", [current.id]);
            current.active = 1;
            matched.push(current);
            continue;
          }
          const legacy = existing.filter((row) => row.name === name && String(row.phone).startsWith("legacy:"));
          if (legacy.length === 1 && !existing.some((row) => row.phone === phone)) {
            const row = legacy[0];
            run(
              "UPDATE person SET job = ?, cohort = ?, phone = ?, nickname = ?, active = 1 WHERE id = ?",
              [job, cohort, phone, name, row.id],
            );
            row.job = job;
            row.cohort = cohort;
            row.phone = phone;
            row.nickname = name;
            row.active = 1;
            matched.push(row);
            continue;
          }
          run(
            `INSERT INTO person (guild_id, name, job, cohort, phone, nickname, active)
             VALUES (?, ?, ?, ?, ?, ?, 1)`,
            [guildId, name, job, cohort, phone, name],
          );
          const inserted = selectRows("SELECT * FROM person WHERE guild_id = ? AND phone = ? AND cohort = ? AND job = ? AND name = ?", [
            guildId,
            phone,
            cohort,
            job,
            name,
          ])[0];
          existing.push(inserted);
          matched.push(inserted);
        }
        for (const row of existing) {
          if (!seen.has(personKey(row))) {
            run("UPDATE person SET active = 0 WHERE id = ?", [row.id]);
            row.active = 0;
          }
        }
        assignNicknames(existing);
        return matched.map((row) => ({
          name: displayName(row),
          job: row.job,
          cohort: row.cohort,
          phone: row.phone,
          baseName: row.name,
        }));
      });
    },
    findReporter(guildId, identity) {
      const row = findPersonRow(guildId, identity ?? {});
      if (!row) {
        return null;
      }
      return { id: row.id, name: row.name, nickname: row.nickname, job: row.job, cohort: row.cohort, phone: row.phone };
    },
    recordReport({
      guildId,
      name,
      job,
      reportedAt,
      reportType,
      content,
      workDate,
      clockTime,
      messageUrl,
      reportDate,
      kind,
      judgedAt,
    }) {
      const personName = String(name ?? "").trim();
      if (!guildId || !workDate || !kind) {
        return null;
      }
      return transaction(() => {
        const person =
          findPersonRow(guildId, { nickname: personName, job }) ??
          oneNewestCohort(
            selectRows(
              "SELECT * FROM person WHERE guild_id = ? AND active = 1 AND job = ? AND (nickname = ? OR name = ?)",
              [guildId, job || "", personName, personName],
            ),
          );
        if (!person) {
          return null;
        }
        const clock = parseClock(clockTime) == null ? null : String(clockTime).trim();
        run(
          `INSERT INTO work_log (
             person_id, reported_at, report_type, content, work_date, clock_time, message_url, report_date
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            person.id,
            reportedAt || "",
            reportType || "",
            content || "",
            workDate,
            clock,
            messageUrl || "",
            reportDate || "",
          ],
        );
        const current = selectRows(
          `SELECT clock_in AS clockIn, clock_out AS clockOut, minutes, judged_at AS judgedAt, corrected
           FROM work_hours WHERE person_id = ? AND work_date = ?`,
          [person.id, workDate],
        )[0];
        const next = nextWorkHours(
          current
            ? {
                clockIn: current.clockIn,
                clockOut: current.clockOut,
                judgedAt: current.judgedAt,
                corrected: Boolean(current.corrected),
              }
            : null,
          { kind, time: clock, judgedAt },
        );
        if (!next) {
          return null;
        }
        run(
          `INSERT INTO work_hours (person_id, work_date, clock_in, clock_out, minutes, judged_at, corrected)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(person_id, work_date) DO UPDATE SET
             clock_in = excluded.clock_in,
             clock_out = excluded.clock_out,
             minutes = excluded.minutes,
             judged_at = excluded.judged_at,
             corrected = excluded.corrected`,
          [
            person.id,
            workDate,
            next.clockIn,
            next.clockOut,
            next.minutes,
            next.judgedAt,
            next.corrected ? 1 : 0,
          ],
        );
        return { name: displayName(person), ...next, weekMinutes: weekMinutesFor(person.id, workDate) };
      });
    },
    weekHoursForDate(guildId, workDate) {
      const range = weekRange(workDate);
      if (!range) {
        return [];
      }
      return selectRows(
        `SELECT COALESCE(NULLIF(person.nickname, ''), person.name) AS name, person.job AS job, person.cohort AS cohort,
                SUM(work_hours.minutes) AS minutes
         FROM work_hours
         JOIN person ON person.id = work_hours.person_id
         WHERE person.guild_id = ? AND work_hours.work_date >= ? AND work_hours.work_date <= ?
           AND work_hours.minutes IS NOT NULL
         GROUP BY person.id
         ORDER BY person.id`,
        [guildId, range.start, range.end],
      ).map((row) => ({
        name: row.name,
        job: row.job ?? "",
        cohort: row.cohort ?? "",
        minutes: row.minutes == null ? null : Number(row.minutes),
      }));
    },
    hoursForDate(guildId, workDate) {
      return selectRows(
        `SELECT COALESCE(NULLIF(person.nickname, ''), person.name) AS name, person.job AS job, person.cohort AS cohort,
                work_hours.clock_in AS clockIn, work_hours.clock_out AS clockOut,
                work_hours.minutes AS minutes, work_hours.judged_at AS judgedAt, work_hours.corrected AS corrected
         FROM work_hours
         JOIN person ON person.id = work_hours.person_id
         WHERE person.guild_id = ? AND work_hours.work_date = ?
         ORDER BY work_hours.id`,
        [guildId, workDate],
      ).map(hoursRow);
    },
    workLogs(guildId, workDate) {
      return selectRows(
        `SELECT COALESCE(NULLIF(person.nickname, ''), person.name) AS name, work_log.report_type AS reportType, work_log.content AS content,
                work_log.clock_time AS clockTime, work_log.work_date AS workDate
         FROM work_log
         JOIN person ON person.id = work_log.person_id
         WHERE person.guild_id = ? AND work_log.work_date = ?
         ORDER BY work_log.id`,
        [guildId, workDate],
      );
    },
    listTable(guildId, table, query = "") {
      const spec = TABLE_LIST[table];
      if (!spec) {
        return null;
      }
      const built = tableQueryClauses(spec, query);
      if (built.error) {
        return { error: built.error };
      }
      const where = built.clause ? `${spec.where} AND (${built.clause})` : spec.where;
      const rows = selectRows(
        `SELECT ${spec.select} FROM ${spec.from} WHERE ${where} ORDER BY ${spec.order}`,
        [guildId, ...built.params],
      );
      return {
        label: spec.label,
        columns: spec.columns,
        rows: rows.map((row) => spec.cells(row)),
      };
    },
    listPeople(guildId) {
      return selectRows(
        "SELECT name, nickname, job, cohort, phone, active FROM person WHERE guild_id = ? ORDER BY id",
        [guildId],
      ).map((row) => ({
        name: row.name,
        nickname: row.nickname,
        job: row.job,
        cohort: row.cohort,
        phone: row.phone,
        active: Boolean(row.active),
      }));
    },
  };
}
