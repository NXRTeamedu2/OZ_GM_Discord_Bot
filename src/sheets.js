import fs from "node:fs";
import path from "node:path";
import { GoogleAuth } from "google-auth-library";
import { clockTime, formatSeoulNow, seoulDayKey } from "./format.js";
import { guildStatePaths } from "./guilds.js";
import { applyStoredHours, formatWeekHours, formatWorkMinutes, openRecords, reportKind, workDateFromReport } from "./records.js";
import { discordIdentity, pickPerson } from "./match.js";
import {
  TASK_READ_LIMIT,
  decideReviewerClose,
  decideSaturatedClose,
  gridOrigin,
  lookupReviewerTask,
  parseTaskSheet,
} from "./reviewer-tasks.js";

const LOG_HEADERS = [
  "작성시각",
  "보고유형",
  "디스코드닉네임",
  "역할",
  "내용",
  "메시지링크",
  "보고일자",
  "불참날짜",
  "대체업무 진행날짜",
];
const ABSENCE_SHEET_TITLE = "업무불참";
const ABSENCE_HEADERS = [
  "작성시각",
  "이름",
  "역할",
  "불참날짜",
  "대체업무 진행날짜",
  "불참사유",
  "메시지링크",
];
const DASHBOARD_HEADERS = [
  "직무",
  "이름",
  "현재 상태",
  "출근시간",
  "퇴근시간",
  "판정 시각",
  "정정 여부",
  "불참 여부",
];
const DASHBOARD_FIELDS = {
  직무: "job",
  이름: "name",
  "현재 상태": "status",
  출근시간: "clockIn",
  퇴근시간: "clockOut",
  "판정 시각": "judgedAt",
  "정정 여부": "corrected",
  "불참 여부": "absent",
  합산시간: "hours",
  "금주 근무시간": "weekHours",
  회차: "cohort",
};
const ABSENT = "미출근";
const FLUSH_WINDOW_MS = 60_000;
const FLUSH_RETRY_MS = 60_000;
const ROSTER_REFRESH_MS = 5 * 60_000;
const TASK_READ_WINDOW_MS = 60_000;
const TASK_REFRESH_DELAY_MS = 60_000;
let sheetCallTimes = [];
const DEFAULT_ROSTER = {
  headerRow: 10,
  nameIndex: 1,
  jobIndex: 3,
  statusIndex: 7,
  cohortIndex: null,
  phoneIndex: null,
  activeStatus: "근무중",
};

function noteSheetCall(now = Date.now()) {
  sheetCallTimes.push(now);
}

function sheetCallsInWindow(now = Date.now()) {
  sheetCallTimes = sheetCallTimes.filter((time) => now - time < TASK_READ_WINDOW_MS);
  return sheetCallTimes.length;
}

export function rosterPeopleFromSheet(values, roster = DEFAULT_ROSTER) {
  const headerIndex = Number(roster.headerRow) - 1;
  if (!Number.isInteger(headerIndex) || headerIndex < 0) {
    return [];
  }
  if (roster.cohortIndex == null || roster.phoneIndex == null) {
    return [];
  }
  const activeStatus = String(roster.activeStatus).replace(/\s+/g, "");
  const people = new Map();
  for (const row of values.slice(headerIndex + 1)) {
    const name = String(row[roster.nameIndex] ?? "").trim();
    const job = String(row[roster.jobIndex] ?? "").trim();
    const cohort = String(row[roster.cohortIndex] ?? "").trim();
    const phone = String(row[roster.phoneIndex] ?? "").replace(/\D/g, "");
    const employment = String(row[roster.statusIndex] ?? "").replace(/\s+/g, "");
    const key = [job, cohort, name, phone].join("\u0000");
    if (!name || !job || !cohort || !phone || employment !== activeStatus || people.has(key)) {
      continue;
    }
    people.set(key, { name, job, cohort, phone });
  }
  return [...people.values()];
}

export function dashboardHeaderMap(headerRow) {
  const map = {};
  headerRow.forEach((cell, index) => {
    const field = DASHBOARD_FIELDS[String(cell ?? "").trim()];
    if (field && map[field] == null) {
      map[field] = index;
    }
  });
  return map;
}

function dashboardValue(person, field) {
  if (field === "corrected" || field === "absent") {
    return Boolean(person[field]);
  }
  return person[field] ?? "";
}

function putDashboardFields(row, map, person) {
  for (const [field, index] of Object.entries(map)) {
    if ((field === "hours" || field === "weekHours") && (person[field] == null || person[field] === "")) {
      continue;
    }
    row[index] = dashboardValue(person, field);
  }
}

function dashboardIdentity(person) {
  return [String(person.name ?? "").trim(), String(person.job ?? "").trim(), String(person.cohort ?? "").trim()].join(
    "\u0000",
  );
}

function dashboardRowIdentity(row, map) {
  return {
    name: String(row[map.name] ?? "").trim(),
    job: map.job == null ? "" : String(row[map.job] ?? "").trim(),
    cohort: map.cohort == null ? "" : String(row[map.cohort] ?? "").trim(),
  };
}

function sameDashboardPerson(sheet, person) {
  if (sheet.name !== String(person.name ?? "").trim()) {
    return false;
  }
  if (sheet.job && sheet.job !== String(person.job ?? "").trim()) {
    return false;
  }
  if (sheet.cohort && sheet.cohort !== String(person.cohort ?? "").trim()) {
    return false;
  }
  return true;
}

export function dashboardGrid(existingValues, people) {
  const header = existingValues[0] ?? [];
  const blankHeader = header.every((cell) => String(cell ?? "").trim() === "");
  const usedHeader = blankHeader ? DASHBOARD_HEADERS : header;
  const map = dashboardHeaderMap(usedHeader);
  if (map.name == null) {
    return null;
  }
  const width = Math.max(usedHeader.length, ...Object.values(map).map((index) => index + 1));
  const paddedHeader = Array.from({ length: width }, (_, index) => usedHeader[index] ?? "");
  const pending = people.map((person) => ({ person, used: false }));
  const rows = [];
  for (const source of existingValues.slice(1)) {
    const row = Array.from({ length: width }, (_, index) => source[index] ?? "");
    const sheet = dashboardRowIdentity(row, map);
    if (!sheet.name) {
      if (row.some((cell) => String(cell ?? "").trim() !== "")) {
        rows.push(row);
      }
      continue;
    }
    const match = pending.find((item) => !item.used && sameDashboardPerson(sheet, item.person));
    if (!match) {
      continue;
    }
    match.used = true;
    putDashboardFields(row, map, match.person);
    rows.push(row);
  }
  for (const item of pending) {
    if (item.used) {
      continue;
    }
    const row = Array.from({ length: width }, () => "");
    putDashboardFields(row, map, item.person);
    rows.push(row);
  }
  return { header: paddedHeader, rows, map, createdHeader: blankHeader };
}

function dashboardCell(row, index) {
  return index == null ? "" : row[index];
}

function dashboardFlag(row, index) {
  return index != null && (row[index] === true || String(row[index] ?? "").toUpperCase() === "TRUE");
}

export function dashboardRows(values) {
  const map = dashboardHeaderMap(values[0] ?? []);
  if (map.name == null) {
    return [];
  }
  return values
    .slice(1)
    .map((row) => ({
      job: String(dashboardCell(row, map.job) ?? "").trim(),
      cohort: map.cohort == null ? "" : String(dashboardCell(row, map.cohort) ?? "").trim(),
      name: String(dashboardCell(row, map.name) ?? "").trim(),
      status: String(dashboardCell(row, map.status) ?? "").trim() || ABSENT,
      clockIn: String(dashboardCell(row, map.clockIn) ?? "").trim() || "-",
      clockOut: String(dashboardCell(row, map.clockOut) ?? "").trim() || "-",
      judgedAt: String(dashboardCell(row, map.judgedAt) ?? "").trim() || "-",
      corrected: dashboardFlag(row, map.corrected),
      absent: dashboardFlag(row, map.absent),
    }))
    .filter((person) => person.name);
}

function columnLetter(count) {
  let n = count;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters || "A";
}

export function applyPeoplePatch(people, nickname, patch, job = "", cohort = "") {
  const picked = pickPerson(nickname, people, job, cohort);
  if (picked.status !== "found") {
    return { status: picked.status, people };
  }
  return {
    status: "updated",
    people: people.map((person, index) => (index === picked.index ? { ...person, ...patch } : person)),
  };
}

function absenceKey(name, job = "") {
  return `${String(name ?? "").trim().toLowerCase()}\u0000${String(job ?? "").trim()}`;
}

export function mergeDashboard(roster, current, { resetTimes, absentNames, now }) {
  return roster.map((person) => {
    const existing = current.find((row) => dashboardIdentity(row) === dashboardIdentity(person));
    const absent = absentNames.has(absenceKey(person.name, person.job));
    if (!existing || resetTimes) {
      return {
        job: person.job,
        cohort: person.cohort || "",
        name: person.name,
        status: absent ? "불참" : ABSENT,
        clockIn: "-",
        clockOut: "-",
        judgedAt: absent ? now : "-",
        corrected: false,
        absent,
      };
    }
    if (absent) {
      return {
        ...existing,
        job: person.job || existing.job,
        cohort: person.cohort || existing.cohort || "",
        name: person.name,
        status: "불참",
        judgedAt: existing.status === "불참" ? existing.judgedAt : now,
        absent: true,
      };
    }
    return {
      ...existing,
      job: person.job || existing.job,
      cohort: person.cohort || existing.cohort || "",
      name: person.name,
    };
  });
}

export function createWorkbook(config) {
  const roster = { ...DEFAULT_ROSTER, ...config.roster };
  const logSpreadsheetId = config.spreadsheetId;
  const dashboardSpreadsheetId = config.dashboardSpreadsheetId || logSpreadsheetId;
  const absenceSpreadsheetId = config.absenceSpreadsheetId || logSpreadsheetId;
  const guildId = config.guildId || "default";
  const { pendingPath, dayPath: statePath, recordsPath } = guildStatePaths(guildId);
  const records = openRecords(recordsPath);
  const auth = new GoogleAuth({
    keyFile: config.serviceAccountPath,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  const titles = new Map();
  const namedTitles = new Set();
  const readyHeaders = new Set();
  let chain = Promise.resolve();
  let dashboardCache = [];
  let todayAbsenceNames = new Set();
  let absenceScheduleLoaded = false;
  let dashboardReady = false;
  let lastDashboardSize = null;
  let rosterDirty = false;
  let flushTimer = null;
  let taskCache = { loaded: false, column: null, people: [], loadedAt: 0 };
  let taskRefreshTimer = null;
  let taskColumnWarned = false;
  let taskSaturatedAt = 0;
  const pending = { logs: [], absences: [], patches: [] };

  loadPending();

  function enqueue(task) {
    const run = chain.then(task, task);
    chain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  function loadPending() {
    if (!fs.existsSync(pendingPath)) {
      return;
    }
    try {
      const saved = JSON.parse(fs.readFileSync(pendingPath, "utf8"));
      pending.logs = Array.isArray(saved.logs) ? saved.logs : [];
      pending.absences = Array.isArray(saved.absences) ? saved.absences : [];
      pending.patches = Array.isArray(saved.patches) ? saved.patches : [];
    } catch (error) {
      console.error("모아 둔 시트 기록을 읽지 못했습니다.", error);
    }
  }

  function persistPending() {
    fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
    fs.writeFileSync(
      pendingPath,
      JSON.stringify(
        {
          logs: pending.logs,
          absences: pending.absences,
          patches: pending.patches,
        },
        null,
        2,
      ),
    );
  }

  function hasSheetWork() {
    return pending.logs.length > 0 || pending.absences.length > 0 || pending.patches.length > 0 || rosterDirty;
  }

  function armFlush(delayMs) {
    if (flushTimer) {
      return;
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      enqueue(() => runFlush()).catch((error) => {
        console.error("시트 일괄 기록 실패", error);
        armFlush(FLUSH_RETRY_MS);
      });
    }, delayMs);
    flushTimer.unref?.();
  }

  function rememberPendingAbsences(targetDate) {
    for (const row of pending.absences) {
      const name = String(row[1] ?? "").trim();
      const job = String(row[2] ?? "").trim();
      if (name && String(row[3] ?? "").trim() === targetDate) {
        todayAbsenceNames.add(absenceKey(name, job));
      }
    }
  }

  function applyToCache(nickname, patch, job = "", cohort = "") {
    const result = applyPeoplePatch(dashboardCache, nickname, patch, job, cohort);
    if (result.status === "updated") {
      dashboardCache = result.people;
    }
    return result.status;
  }

  function storedHoursPatch(stored) {
    return {
      clockIn: stored.clockIn || "-",
      clockOut: stored.clockOut || "-",
      judgedAt: stored.judgedAt || "-",
      corrected: Boolean(stored.corrected),
      hours: formatWorkMinutes(stored.minutes),
      weekHours: formatWeekHours(stored.weekMinutes),
      ...(stored.clockOut ? { status: "퇴근" } : stored.clockIn ? { status: "근무중" } : {}),
    };
  }

  function rememberWork(logRow, patch, nickname, job = "") {
    if (!logRow) {
      return null;
    }
    const identity = discordIdentity(nickname, job);
    const kind = reportKind(logRow[1]);
    const workDate = workDateFromReport(logRow[6]);
    if (!identity || !kind || !workDate) {
      return null;
    }
    try {
      return records.recordReport({
        guildId,
        name: identity.nickname,
        job: identity.job,
        reportedAt: String(logRow[0] ?? ""),
        reportType: String(logRow[1] ?? ""),
        content: String(logRow[4] ?? ""),
        workDate,
        clockTime: clockTime(String(logRow[6] ?? "")),
        messageUrl: String(logRow[5] ?? ""),
        reportDate: String(logRow[6] ?? ""),
        kind,
        judgedAt: patch?.judgedAt || String(logRow[0] ?? ""),
      });
    } catch (error) {
      console.error(`근무 기록을 저장하지 못했습니다. ${nickname}`, error);
      return null;
    }
  }

  function replayPatches(people) {
    let current = people;
    for (const item of pending.patches) {
      const result = applyPeoplePatch(current, item.nickname, item.patch, item.job || "", item.cohort || "");
      if (result.status === "updated") {
        current = result.people;
      } else {
        console.warn(`대시보드 닉네임 반영 안 됨: ${item.nickname} (${result.status})`);
      }
    }
    return current;
  }

  async function request(spreadsheetId, suffix, options = {}) {
    noteSheetCall();
    const client = await auth.getClient();
    const accessToken = await client.getAccessToken();
    const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}${suffix}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${accessToken.token}`,
        "Content-Type": "application/json",
      },
    });
    const text = await response.text();
    const body = text ? JSON.parse(text) : null;
    if (!response.ok) {
      throw new Error(body?.error?.message ?? `구글 시트 요청 실패 (${response.status})`);
    }
    return body;
  }

  function rangeOf(title, a1) {
    return encodeURIComponent(`'${title.replaceAll("'", "''")}'!${a1}`);
  }

  async function sheetTitle(spreadsheetId, sheetId) {
    const key = `${spreadsheetId}:${sheetId}`;
    if (titles.has(key)) {
      return titles.get(key);
    }
    const metadata = await request(spreadsheetId, "?fields=sheets.properties");
    const sheet = metadata.sheets?.find((item) => item.properties.sheetId === sheetId);
    if (!sheet) {
      throw new Error(`시트 gid ${sheetId}를 찾지 못했습니다.`);
    }
    titles.set(key, sheet.properties.title);
    return sheet.properties.title;
  }

  async function ensureSheetByTitle(spreadsheetId, title) {
    const key = `${spreadsheetId}:${title}`;
    if (namedTitles.has(key)) {
      return title;
    }
    const metadata = await request(spreadsheetId, "?fields=sheets.properties.title");
    const exists = metadata.sheets?.some((sheet) => sheet.properties.title === title);
    if (!exists) {
      await request(spreadsheetId, ":batchUpdate", {
        method: "POST",
        body: JSON.stringify({
          requests: [{ addSheet: { properties: { title } } }],
        }),
      });
    }
    namedTitles.add(key);
    return title;
  }

  async function readValues(spreadsheetId, title, a1) {
    const body = await request(spreadsheetId, `/values/${rangeOf(title, a1)}`);
    return body.values ?? [];
  }

  async function writeValues(spreadsheetId, title, a1, values) {
    await request(spreadsheetId, `/values/${rangeOf(title, a1)}?valueInputOption=RAW`, {
      method: "PUT",
      body: JSON.stringify({ values }),
    });
  }

  async function clearValues(spreadsheetId, title, a1) {
    await request(spreadsheetId, `/values/${rangeOf(title, a1)}:clear`, { method: "POST", body: "{}" });
  }

  async function ensureHeader(spreadsheetId, title, headers, a1, headerKey) {
    if (readyHeaders.has(headerKey)) {
      return;
    }
    const rows = await readValues(spreadsheetId, title, a1);
    const current = rows[0] ?? [];
    const matches = headers.every((header, index) => current[index] === header);
    if (!matches) {
      await writeValues(spreadsheetId, title, a1, [headers]);
    }
    readyHeaders.add(headerKey);
  }

  async function formatDashboard(map, width) {
    const requests = Object.entries(map)
      .filter(([field]) => field === "corrected" || field === "absent")
      .map(([, index]) => ({
        repeatCell: {
          range: {
            sheetId: config.dashboardSheetId,
            startRowIndex: 1,
            startColumnIndex: index,
            endColumnIndex: index + 1,
          },
          cell: {
            dataValidation: {
              condition: { type: "BOOLEAN" },
              strict: true,
              showCustomUi: true,
            },
          },
          fields: "dataValidation",
        },
      }));
    requests.push({
      repeatCell: {
        range: {
          sheetId: config.dashboardSheetId,
          startColumnIndex: 0,
          endColumnIndex: width,
        },
        cell: {
          userEnteredFormat: {
            horizontalAlignment: "CENTER",
          },
        },
        fields: "userEnteredFormat.horizontalAlignment",
      },
    });
    await request(dashboardSpreadsheetId, ":batchUpdate", {
      method: "POST",
      body: JSON.stringify({ requests }),
    });
  }

  function readDay() {
    if (!fs.existsSync(statePath)) {
      return null;
    }
    return JSON.parse(fs.readFileSync(statePath, "utf8")).date ?? null;
  }

  function writeDay(date) {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify({ date }, null, 2));
  }

  function clonePeople(people) {
    return people.map((person) => ({ ...person }));
  }

  async function readDashboardSheet() {
    const dashboardTitle = await sheetTitle(dashboardSpreadsheetId, config.dashboardSheetId);
    return dashboardRows(await readValues(dashboardSpreadsheetId, dashboardTitle, "A1:ZZ"));
  }

  async function loadRoster() {
    const body = await request(config.rosterSpreadsheetId, "/values:batchGetByDataFilter", {
      method: "POST",
      body: JSON.stringify({
        dataFilters: [
          {
            gridRange: {
              sheetId: config.rosterSheetId,
              startColumnIndex: 0,
              endColumnIndex:
                Math.max(
                  roster.nameIndex,
                  roster.jobIndex,
                  roster.statusIndex,
                  roster.cohortIndex ?? 0,
                  roster.phoneIndex ?? 0,
                ) + 1,
            },
          },
        ],
        majorDimension: "ROWS",
      }),
    });
    const values = body.valueRanges?.[0]?.valueRange?.values ?? [];
    return rosterPeopleFromSheet(values, roster);
  }

  async function writeDashboard(people) {
    const dashboardTitle = await sheetTitle(dashboardSpreadsheetId, config.dashboardSheetId);
    const existing = await readValues(dashboardSpreadsheetId, dashboardTitle, "A1:ZZ");
    const grid = dashboardGrid(existing, people);
    if (!grid) {
      throw new Error("대시보드 1행에서 이름 열을 찾지 못했습니다.");
    }
    const endColumn = columnLetter(grid.header.length);
    await writeValues(dashboardSpreadsheetId, dashboardTitle, `A1:${endColumn}${grid.rows.length + 1}`, [
      grid.header,
      ...grid.rows,
    ]);
    await formatDashboard(grid.map, grid.header.length);
    if (lastDashboardSize === null || grid.rows.length < lastDashboardSize) {
      await clearValues(dashboardSpreadsheetId, dashboardTitle, `A${grid.rows.length + 2}:${endColumn}1000`);
    }
    lastDashboardSize = grid.rows.length;
    await refreshDashboardFilter(grid.rows.length, grid.header.length);
  }

  async function refreshDashboardFilter(rowCount, columnCount) {
    try {
      const metadata = await request(
        dashboardSpreadsheetId,
        "?fields=sheets(properties.sheetId,basicFilter(range,sortSpecs,criteria,filterSpecs))",
      );
      const sheet = metadata.sheets?.find((item) => item.properties.sheetId === config.dashboardSheetId);
      const filter = sheet?.basicFilter;
      if (!filter) {
        return;
      }
      const range = {
        sheetId: config.dashboardSheetId,
        startRowIndex: filter.range?.startRowIndex ?? 0,
        endRowIndex: Math.max(filter.range?.endRowIndex ?? 0, rowCount + 1),
        startColumnIndex: filter.range?.startColumnIndex ?? 0,
        endColumnIndex: Math.max(filter.range?.endColumnIndex ?? 0, columnCount),
      };
      await request(dashboardSpreadsheetId, ":batchUpdate", {
        method: "POST",
        body: JSON.stringify({
          requests: [
            { clearBasicFilter: { sheetId: config.dashboardSheetId } },
            {
              setBasicFilter: {
                filter: {
                  range,
                  ...(filter.sortSpecs ? { sortSpecs: filter.sortSpecs } : {}),
                  ...(filter.criteria ? { criteria: filter.criteria } : {}),
                  ...(filter.filterSpecs ? { filterSpecs: filter.filterSpecs } : {}),
                },
              },
            },
          ],
        }),
      });
    } catch (error) {
      console.error("대시보드 필터를 다시 적용하지 못했습니다.", error);
    }
  }

  async function syncRoster(resetTimes, { write }) {
    const roster = records.syncRosterPeople(guildId, await loadRoster());
    const current = dashboardCache.length > 0 ? dashboardCache : await readDashboardSheet();
    const today = seoulDayKey();
    const before = JSON.stringify(dashboardCache);
    dashboardCache = applyStoredHours(
      replayPatches(
        mergeDashboard(roster, current, {
          resetTimes,
          absentNames: todayAbsenceNames,
          now: formatSeoulNow(),
        }),
      ),
      records.hoursForDate(guildId, today),
      records.weekHoursForDate(guildId, today),
    );
    if (JSON.stringify(dashboardCache) !== before) {
      rosterDirty = true;
    }
    if (write) {
      await writeDashboard(clonePeople(dashboardCache));
      if (pending.patches.length === 0) {
        rosterDirty = false;
      }
    }
  }

  async function appendRows(spreadsheetId, title, headerKey, headers, headerRange, columns, rows) {
    await ensureHeader(spreadsheetId, title, headers, headerRange, headerKey);
    await request(
      spreadsheetId,
      `/values/${rangeOf(title, columns)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      { method: "POST", body: JSON.stringify({ values: rows }) },
    );
  }

  async function writeQueuedLogs() {
    const rows = pending.logs.slice();
    if (!rows.length) {
      return 0;
    }
    const title = await sheetTitle(logSpreadsheetId, config.logSheetId);
    await appendRows(logSpreadsheetId, title, "log", LOG_HEADERS, "A1:I1", "A:I", rows);
    pending.logs.splice(0, rows.length);
    persistPending();
    return rows.length;
  }

  async function writeQueuedAbsences() {
    if (config.absenceSheetId == null || config.absenceSheetId === "") {
      return 0;
    }
    const rows = pending.absences.slice();
    if (!rows.length) {
      return 0;
    }
    const title = await absenceTitle();
    await appendRows(absenceSpreadsheetId, title, "absence", ABSENCE_HEADERS, "A1:G1", "A:G", rows);
    pending.absences.splice(0, rows.length);
    persistPending();
    return rows.length;
  }

  async function writeQueuedDashboard() {
    if (pending.patches.length === 0 && !rosterDirty) {
      return false;
    }
    if (dashboardCache.length === 0) {
      throw new Error("대시보드 명단을 불러오기 전에 출근부를 저장할 수 없습니다.");
    }
    const patchCount = pending.patches.length;
    await writeDashboard(clonePeople(dashboardCache));
    pending.patches.splice(0, patchCount);
    if (pending.patches.length === 0) {
      rosterDirty = false;
    }
    persistPending();
    return true;
  }

  function queuedPeople() {
    const names = [
      ...pending.logs.map((row) => row[2]),
      ...pending.absences.map((row) => row[1]),
      ...pending.patches.map((item) => item.nickname),
    ];
    return [...new Set(names.map((name) => String(name ?? "").trim()).filter(Boolean))];
  }

  async function flushPending() {
    if (!hasSheetWork()) {
      return { ok: true, logCount: 0, absenceCount: 0, dashboardWritten: false };
    }
    const people = queuedPeople();
    const peopleText = people.length > 0 ? ` 대상: ${people.join(", ")}` : "";
    let logCount = 0;
    let absenceCount = 0;
    let dashboardWritten = false;
    try {
      logCount = await writeQueuedLogs();
      absenceCount = await writeQueuedAbsences();
      dashboardWritten = await writeQueuedDashboard();
    } catch (error) {
      console.error(`시트 일괄 기록 실패${peopleText}`, error);
      return { ok: false, logCount, absenceCount, dashboardWritten };
    }
    const parts = [`로그 ${logCount}건`, `불참 ${absenceCount}건`];
    if (dashboardWritten) {
      parts.push("대시보드 갱신");
    }
    console.log(`시트 일괄 기록: ${parts.join(", ")}${peopleText}`);
    return { ok: true, logCount, absenceCount, dashboardWritten };
  }

  async function runFlush() {
    const result = await flushPending();
    if (!result.ok) {
      armFlush(FLUSH_RETRY_MS);
      return;
    }
    if (hasSheetWork()) {
      armFlush(FLUSH_WINDOW_MS);
    }
  }

  async function absenceTitle() {
    if (config.absenceSheetId == null || config.absenceSheetId === "") {
      return ensureSheetByTitle(absenceSpreadsheetId, ABSENCE_SHEET_TITLE);
    }
    return sheetTitle(absenceSpreadsheetId, Number(config.absenceSheetId));
  }

  async function refreshAbsenceSchedule(targetDate) {
    if (config.absenceSheetId == null || config.absenceSheetId === "") {
      return;
    }
    const title = await absenceTitle();
    await ensureHeader(absenceSpreadsheetId, title, ABSENCE_HEADERS, "A1:G1", "absence");
    const rows = await readValues(absenceSpreadsheetId, title, "A:G");
    const entries = rows.slice(1);
    const active = entries.filter((row) => {
      const absenceDate = String(row[3] ?? "").trim();
      return !absenceDate || absenceDate >= targetDate;
    });

    if (active.length !== entries.length) {
      await writeValues(absenceSpreadsheetId, title, `A1:G${active.length + 1}`, [ABSENCE_HEADERS, ...active]);
      await clearValues(absenceSpreadsheetId, title, `A${active.length + 2}:G${entries.length + 1}`);
    }

    todayAbsenceNames = new Set(
      active
        .filter((row) => String(row[3] ?? "").trim() === targetDate && String(row[1] ?? "").trim())
        .map((row) => absenceKey(row[1], row[2])),
    );
    rememberPendingAbsences(targetDate);
    absenceScheduleLoaded = true;
  }

  async function publishCachedDashboard() {
    if (hasSheetWork()) {
      if (!((await flushPending()).ok)) {
        armFlush(FLUSH_RETRY_MS);
        return;
      }
      if (hasSheetWork()) {
        armFlush(FLUSH_WINDOW_MS);
      }
      return;
    }
    if (!rosterDirty) {
      return;
    }
    try {
      await writeDashboard(clonePeople(dashboardCache));
      rosterDirty = false;
    } catch (error) {
      console.error("대시보드 명단 갱신 실패", error);
      armFlush(FLUSH_RETRY_MS);
    }
  }

  async function catchUpDay() {
    const today = seoulDayKey();
    const saved = readDay();
    const todayLabel = today.replaceAll("-", ".");
    const loadedNow = !dashboardReady;
    if (loadedNow) {
      if (saved !== null && saved !== today) {
        dashboardCache = replayPatches(await readDashboardSheet());
        if (dashboardCache.length === 0) {
          if (!absenceScheduleLoaded) {
            await refreshAbsenceSchedule(todayLabel);
          }
          await syncRoster(false, { write: false });
        }
        rosterDirty =
          rosterDirty || pending.logs.length > 0 || pending.absences.length > 0 || pending.patches.length > 0;
      } else {
        if (!absenceScheduleLoaded) {
          await refreshAbsenceSchedule(todayLabel);
        }
        await syncRoster(false, { write: false });
      }
      dashboardReady = true;
    }

    if (saved !== null && saved !== today) {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (hasSheetWork() && !((await flushPending()).ok)) {
        console.error("모아 둔 시트 기록을 마치지 못해 자정 초기화를 미뤘습니다.");
        armFlush(FLUSH_RETRY_MS);
        return;
      }
      await refreshAbsenceSchedule(todayLabel);
      await syncRoster(true, { write: true });
      writeDay(today);
      console.log("자정이 지나 출근·퇴근 시각을 비웠습니다.");
      if (hasSheetWork() && !((await flushPending()).ok)) {
        armFlush(FLUSH_RETRY_MS);
      } else if (hasSheetWork()) {
        armFlush(FLUSH_WINDOW_MS);
      }
      return;
    }

    if (loadedNow) {
      await publishCachedDashboard();
      if (saved !== today) {
        writeDay(today);
        console.log("대시보드 명단을 채웠습니다.");
      }
    }
  }

  async function refreshRoster() {
    if (!dashboardReady) {
      return;
    }
    await refreshAbsenceSchedule(seoulDayKey().replaceAll("-", "."));
    await syncRoster(false, { write: false });
    if (!rosterDirty) {
      return;
    }
    if (flushTimer || pending.logs.length > 0 || pending.absences.length > 0 || pending.patches.length > 0) {
      armFlush(FLUSH_WINDOW_MS);
      return;
    }
    try {
      await writeDashboard(clonePeople(dashboardCache));
      rosterDirty = false;
    } catch (error) {
      console.error("대시보드 명단 갱신 실패", error);
      armFlush(FLUSH_RETRY_MS);
    }
  }

  function clearTaskRefresh() {
    if (!taskRefreshTimer) {
      return;
    }
    clearTimeout(taskRefreshTimer);
    taskRefreshTimer = null;
  }

  function scheduleTaskRefresh() {
    if (taskRefreshTimer) {
      return;
    }
    taskRefreshTimer = setTimeout(() => {
      taskRefreshTimer = null;
      enqueue(() => loadReviewerTasks()).catch((error) => {
        console.error("리뷰어 작업 현황 갱신 실패", error);
      });
    }, TASK_REFRESH_DELAY_MS);
    taskRefreshTimer.unref?.();
  }

  async function loadReviewerTasks() {
    const body = await request(config.taskSpreadsheetId, "/values:batchGetByDataFilter", {
      method: "POST",
      body: JSON.stringify({
        dataFilters: [
          {
            gridRange: {
              sheetId: config.taskSheetId,
              startColumnIndex: 15,
              endColumnIndex: 24,
            },
          },
        ],
        majorDimension: "ROWS",
      }),
    });
    const valueRange = body.valueRanges?.[0]?.valueRange ?? {};
    const origin = gridOrigin(valueRange.range);
    taskCache = parseTaskSheet(valueRange.values ?? [], {
      startRow: origin.startRow,
      startColumn: origin.startColumn,
      today: seoulDayKey(),
    });
    taskCache.loadedAt = Date.now();
    clearTaskRefresh();
    if (taskCache.column == null && !taskColumnWarned) {
      taskColumnWarned = true;
      console.error("리뷰어 작업 시트에서 오늘 날짜 열을 찾지 못했습니다.");
    }
  }

  function taskCacheFresh(now = Date.now()) {
    return taskCache.loaded && now - taskCache.loadedAt < TASK_READ_WINDOW_MS;
  }

  async function reviewClose(nickname) {
    const status = lookupReviewerTask(taskCache, nickname);
    const reads = sheetCallsInWindow();
    if (reads >= TASK_READ_LIMIT) {
      if (!taskSaturatedAt) {
        taskSaturatedAt = Date.now();
      }
      const saturated = decideSaturatedClose({
        status,
        cacheLoadedAt: taskCache.loadedAt,
        limitMarkedAt: taskSaturatedAt,
        refreshPending: Boolean(taskRefreshTimer),
      });
      if (saturated === "retry") {
        scheduleTaskRefresh();
        return "retry";
      }
      return saturated;
    }
    taskSaturatedAt = 0;
    const decision = decideReviewerClose({
      status,
      readsInWindow: sheetCallsInWindow(),
      cacheFresh: taskCacheFresh(),
      limit: TASK_READ_LIMIT,
    });
    if (decision === "retry") {
      scheduleTaskRefresh();
      return "retry";
    }
    if (decision !== "refresh") {
      return decision;
    }
    try {
      await loadReviewerTasks();
    } catch (error) {
      console.error(`리뷰어 작업 현황을 읽지 못했습니다. ${nickname}`, error);
      return status === "pending" ? "block" : "allow";
    }
    const next = lookupReviewerTask(taskCache, nickname);
    if (next === "missing") {
      return "missing";
    }
    return next === "pending" ? "block" : "allow";
  }

  return {
    isDashboardReady() {
      return dashboardReady;
    },
    listTable(table, query = "") {
      return records.listTable(guildId, table, query);
    },
    roleForNickname(nickname, job = "") {
      const found = records.findReporter(guildId, discordIdentity(nickname, job));
      if (!found) {
        return null;
      }
      const picked = pickPerson(found.nickname, dashboardCache, found.job, found.cohort);
      return picked.status === "found" ? found.job : null;
    },
    checkReviewerClose(nickname) {
      if (!config.taskSpreadsheetId) {
        return Promise.resolve("allow");
      }
      return enqueue(() => reviewClose(nickname));
    },
    reloadRoster() {
      return enqueue(async () => {
        let rosterOk = false;
        let tasksOk = false;
        try {
          await refreshAbsenceSchedule(seoulDayKey().replaceAll("-", "."));
          await syncRoster(false, { write: true });
          dashboardReady = true;
          rosterOk = true;
        } catch (error) {
          console.error("원본 명단 갱신 실패", error);
          if (rosterDirty) {
            armFlush(FLUSH_RETRY_MS);
          }
        }
        try {
          await loadReviewerTasks();
          tasksOk = true;
        } catch (error) {
          console.error("리뷰어 작업 현황 갱신 실패", error);
        }
        return { ok: rosterOk, tasksOk, count: dashboardCache.length };
      });
    },
    flushNow() {
      return enqueue(async () => {
        if (!dashboardReady || dashboardCache.length === 0) {
          return { ok: false, reason: "loading" };
        }
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        rosterDirty = true;
        const result = await flushPending();
        if (!result.ok) {
          armFlush(FLUSH_RETRY_MS);
          return { ok: false, reason: "failed" };
        }
        if (hasSheetWork()) {
          armFlush(FLUSH_WINDOW_MS);
        }
        return { ok: true, ...result };
      });
    },
    noteReport({ logRow, absenceRow, nickname, job = "", patch }) {
      const identity = discordIdentity(nickname, job);
      const found = identity ? records.findReporter(guildId, identity) : null;
      const cohort = found?.cohort || "";
      let attendance = "skipped";
      if (patch) {
        attendance = applyToCache(nickname, patch, identity?.job || "", cohort);
        if (attendance === "updated") {
          pending.patches.push({ nickname, job: identity?.job || "", cohort, patch: { ...patch } });
        }
      }
      const stored = rememberWork(logRow, patch, nickname, job);
      if (stored) {
        const overlaid = applyToCache(nickname, storedHoursPatch(stored), identity?.job || "", cohort);
        if (overlaid === "updated") {
          attendance = "updated";
          pending.patches.push({ nickname, job: identity?.job || "", cohort, patch: storedHoursPatch(stored) });
        }
      }
      if (logRow) {
        pending.logs.push(logRow);
      }
      if (absenceRow) {
        pending.absences.push(absenceRow);
        const name = String(absenceRow[1] ?? "").trim();
        const absenceDate = String(absenceRow[3] ?? "").trim();
        if (name && absenceDate === seoulDayKey().replaceAll("-", ".")) {
          todayAbsenceNames.add(absenceKey(name, absenceRow[2]));
        }
      }
      try {
        persistPending();
      } catch (error) {
        console.error("모아 둔 시트 기록을 저장하지 못했습니다.", error);
      }
      armFlush(FLUSH_WINDOW_MS);
      return attendance;
    },
    startDayWatcher() {
      const tick = () => {
        enqueue(() => catchUpDay()).catch((error) => console.error("대시보드 날짜 갱신 실패", error));
      };
      tick();
      const dayTimer = setInterval(tick, 30_000);
      dayTimer.unref?.();
      const rosterTimer = setInterval(() => {
        enqueue(() => refreshRoster()).catch((error) => console.error("대시보드 명단 갱신 실패", error));
      }, ROSTER_REFRESH_MS);
      rosterTimer.unref?.();
      return () => {
        clearInterval(dayTimer);
        clearInterval(rosterTimer);
      };
    },
  };
}
