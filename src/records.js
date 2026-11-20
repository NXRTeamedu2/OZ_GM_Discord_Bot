import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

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
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE (guild_id, name)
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

export function applyStoredHours(people, rows, weekRows = []) {
  const byName = new Map(rows.map((row) => [row.name.toLowerCase(), row]));
  const byWeek = new Map(weekRows.map((row) => [row.name.toLowerCase(), row.minutes]));
  return people.map((person) => {
    const key = String(person.name ?? "").toLowerCase();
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

export function openRecords(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = fs.existsSync(filePath) ? new SQL.Database(fs.readFileSync(filePath)) : new SQL.Database();
  db.exec(SCHEMA);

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

  function upsertPerson(guildId, name, job) {
    run(
      `INSERT INTO person (guild_id, name, job, active)
       VALUES (?, ?, ?, 1)
       ON CONFLICT(guild_id, name) DO UPDATE SET job = excluded.job, active = 1`,
      [guildId, name, job || ""],
    );
    return selectRows(
      "SELECT id, name FROM person WHERE guild_id = ? AND name = ? COLLATE NOCASE",
      [guildId, name],
    )[0];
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
      clockIn: row.clockIn ?? null,
      clockOut: row.clockOut ?? null,
      minutes: row.minutes == null ? null : Number(row.minutes),
      judgedAt: row.judgedAt ?? null,
      corrected: Boolean(row.corrected),
    };
  }

  save();

  return {
    syncPeople(guildId, people) {
      transaction(() => {
        const existing = selectRows("SELECT id, name FROM person WHERE guild_id = ?", [guildId]);
        const activeNames = new Set(people.map((person) => String(person.name).toLowerCase()));
        for (const person of people) {
          const name = String(person.name ?? "").trim();
          if (!name) {
            continue;
          }
          upsertPerson(guildId, name, person.job);
        }
        for (const row of existing) {
          if (!activeNames.has(String(row.name).toLowerCase())) {
            run("UPDATE person SET active = 0 WHERE id = ?", [row.id]);
          }
        }
      });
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
      if (!guildId || !personName || !workDate || !kind) {
        return null;
      }
      return transaction(() => {
        const person = upsertPerson(guildId, personName, job);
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
        return { name: person.name, ...next, weekMinutes: weekMinutesFor(person.id, workDate) };
      });
    },
    weekHoursForDate(guildId, workDate) {
      const range = weekRange(workDate);
      if (!range) {
        return [];
      }
      return selectRows(
        `SELECT person.name AS name, SUM(work_hours.minutes) AS minutes
         FROM work_hours
         JOIN person ON person.id = work_hours.person_id
         WHERE person.guild_id = ? AND work_hours.work_date >= ? AND work_hours.work_date <= ?
           AND work_hours.minutes IS NOT NULL
         GROUP BY person.id
         ORDER BY person.id`,
        [guildId, range.start, range.end],
      ).map((row) => ({ name: row.name, minutes: row.minutes == null ? null : Number(row.minutes) }));
    },
    hoursForDate(guildId, workDate) {
      return selectRows(
        `SELECT person.name AS name, work_hours.clock_in AS clockIn, work_hours.clock_out AS clockOut,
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
        `SELECT person.name AS name, work_log.report_type AS reportType, work_log.content AS content,
                work_log.clock_time AS clockTime, work_log.work_date AS workDate
         FROM work_log
         JOIN person ON person.id = work_log.person_id
         WHERE person.guild_id = ? AND work_log.work_date = ?
         ORDER BY work_log.id`,
        [guildId, workDate],
      );
    },
    listPeople(guildId) {
      return selectRows(
        "SELECT name, job, active FROM person WHERE guild_id = ? ORDER BY id",
        [guildId],
      ).map((row) => ({ name: row.name, job: row.job, active: Boolean(row.active) }));
    },
  };
}
