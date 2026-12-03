import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildModal } from "./modal.js";
import {
  clockTime,
  formatLogTime,
  normalizeClockTime,
  normalizeMonthDay,
  normalizeReportDate,
  toBulletList,
} from "./format.js";
import { discordIdentity, displayNameKey, jobFromRoles, matchScore, pickPerson } from "./match.js";
import { createGuildSettings, describeGuildSettings, parseSheetLink, rosterIndexes } from "./guilds.js";
import { applyPeoplePatch, dashboardGrid, dashboardRows, mergeDashboard, rosterPeopleFromSheet } from "./sheets.js";
import {
  decideReviewerClose,
  decideSaturatedClose,
  lookupReviewerTask,
  parseTaskSheet,
  taskAllowsClose,
} from "./reviewer-tasks.js";
import {
  activeCohortNumber,
  applyStoredHours,
  cohortNumber,
  formatWeekHours,
  formatWorkMinutes,
  nextNickname,
  nextWorkHours,
  openRecords,
  parseTableQuery,
  weekRange,
  workMinutes,
} from "./records.js";
import { REPORTS } from "./reports.js";

for (const report of REPORTS) {
  const json = buildModal(report, "수습 연구원", report.correctionChoice ? "daily" : null).toJSON();
  const expectedCount = report.absenceDates ? 5 : 3;
  if (json.components.length !== expectedCount) {
    throw new Error(`${report.id} 모달 구성 요소가 ${expectedCount}개가 아닙니다.`);
  }
  if (!json.components.some((component) => component.content?.includes("수습 연구원"))) {
    throw new Error("대시보드 역할이 모달에 읽기 전용으로 표시되지 않았습니다.");
  }
}

const absentReport = REPORTS.find((report) => report.id === "absent");
const absentModal = buildModal(absentReport, "수습 연구원").toJSON();
if (
  absentModal.components[2].component?.custom_id !== "absenceDate" ||
  absentModal.components[3].component?.custom_id !== "replacementDate"
) {
  throw new Error("불참 보고 날짜 입력칸이 없습니다.");
}

const correctionReport = REPORTS.find((report) => report.id === "correction");
const correction = buildModal(correctionReport, "수습 연구원", "daily").toJSON();
const closeCorrection = buildModal(correctionReport, "수습 연구원", "close").toJSON();
if (
  correction.components[0].component?.custom_id !== "clockIn" ||
  closeCorrection.components[0].component?.custom_id !== "clockOut"
) {
  throw new Error("정정 유형에 맞는 시간 입력칸이 없습니다.");
}

const date = normalizeReportDate("2026.9.29 13:00");
if (date !== "2026.09.29 13:00") {
  throw new Error(`날짜 정규화 결과가 예상과 다릅니다: ${date}`);
}
if (normalizeReportDate("어제") !== null) {
  throw new Error("잘못된 날짜를 통과시켰습니다.");
}

const bullets = toBulletList("- GM-006 과제 완료 및 리뷰\n추가 확인");
if (bullets !== "• GM-006 과제 완료 및 리뷰\n• 추가 확인") {
  throw new Error(`글머리표 변환 결과가 예상과 다릅니다: ${bullets}`);
}

if (formatLogTime(new Date("2026-10-22T00:54:07Z")) !== "2026-10-22 09:54:07") {
  throw new Error("로그 시각이 한국 시간 초 단위가 아닙니다.");
}
if (clockTime("2026.09.29 13:05") !== "13:05") {
  throw new Error("시각 추출에 실패했습니다.");
}
if (normalizeClockTime("9:05") !== "09:05" || normalizeClockTime("25:00") !== null) {
  throw new Error("출퇴근시간 정규화에 실패했습니다.");
}
const fixedNow = new Date("2026-10-06T06:00:00Z");
if (
  normalizeMonthDay("10.07", fixedNow) !== "2026.10.07" ||
  normalizeMonthDay("1월 2일", fixedNow) !== "2027.01.02" ||
  normalizeMonthDay("2.30", fixedNow) !== null
) {
  throw new Error("월일 정규화에 실패했습니다.");
}
if (matchScore("주환서_러닝헬퍼", "주환서") !== 2 || matchScore("주환서", "주환서") !== 2) {
  throw new Error("이름 비교 점수가 예상과 다릅니다.");
}
if (matchScore("다른사람_주환서", "주환서") !== 0 || matchScore("주환서러닝헬퍼", "주환서") !== 0) {
  throw new Error("언더바 앞부분만 비교해야 합니다.");
}
if (displayNameKey("Song Junho_조교") !== "Song Junho") {
  throw new Error("로그용 디스코드 이름 추출에 실패했습니다.");
}
const roleJob = jobFromRoles(["@everyone", "러닝헬퍼 - 리뷰어", "다른역할"]);
if (roleJob.status !== "found" || roleJob.job !== "리뷰어") {
  throw new Error("러닝헬퍼 역할에서 직무를 읽지 못했습니다.");
}
if (jobFromRoles(["러닝헬퍼 - 리뷰어", "러닝헬퍼 - 기획"]).status !== "ambiguous") {
  throw new Error("직무 역할이 둘일 때 하나를 골랐습니다.");
}
if (jobFromRoles(["관리자"]).status !== "missing") {
  throw new Error("직무 역할이 없는데 통과했습니다.");
}
const identity = discordIdentity("송준호A_버려지는말", "리뷰어");
if (identity?.nickname !== "송준호A" || identity?.job !== "리뷰어") {
  throw new Error("닉네임과 역할 직무를 같이 읽지 못했습니다.");
}
const picked = pickPerson("주환서_러닝헬퍼", [{ name: "김민수" }, { name: "주환서" }]);
if (picked.status !== "found" || picked.index !== 1) {
  throw new Error("대시보드 대상 찾기에 실패했습니다.");
}

const dashboardPerson = {
  job: "러닝헬퍼",
  name: "주환서",
  status: "퇴근",
  clockIn: "09:00",
  clockOut: "18:00",
  judgedAt: "2026.10.07 18:00",
  corrected: false,
  absent: false,
};
const roster = [{ name: "주환서", job: "러닝헬퍼" }];
const kept = mergeDashboard(roster, [dashboardPerson], {
  resetTimes: false,
  absentNames: new Set(),
  now: "-",
});
if (kept[0].clockOut !== "18:00") {
  throw new Error("명단 갱신이 퇴근시간을 지웠습니다.");
}
const reset = mergeDashboard(roster, [dashboardPerson], {
  resetTimes: true,
  absentNames: new Set(),
  now: "-",
});
if (reset[0].clockOut !== "-" || reset[0].status !== "미출근") {
  throw new Error("자정 초기화가 퇴근시간을 비우지 않았습니다.");
}
const absent = mergeDashboard(roster, [dashboardPerson], {
  resetTimes: false,
  absentNames: new Set(["주환서\u0000러닝헬퍼"]),
  now: "2026.10.07 00:00",
});
if (absent[0].status !== "불참" || absent[0].clockOut !== "18:00" || absent[0].absent !== true) {
  throw new Error("불참 갱신이 기존 시각을 잃었습니다.");
}
const patched = applyPeoplePatch([dashboardPerson], "주환서_러닝헬퍼", {
  status: "퇴근",
  clockOut: "19:00",
  judgedAt: "2026.10.07 19:00",
});
if (patched.status !== "updated" || patched.people[0].clockOut !== "19:00" || patched.people[0].clockIn !== "09:00") {
  throw new Error("퇴근 반영이 해당 시각만 고치지 않았습니다.");
}
const missed = applyPeoplePatch([dashboardPerson], "없는사람", { clockOut: "19:00" });
if (missed.status !== "not_found" || missed.people[0].clockOut !== "18:00") {
  throw new Error("없는 닉네임이 대시보드를 바꿨습니다.");
}
const shiftedDashboard = dashboardRows([
  ["메모", "이름", "출근시간", "직무"],
  ["유지", "김근무", "09:00", "리뷰어"],
]);
if (shiftedDashboard.length !== 1 || shiftedDashboard[0].job !== "리뷰어" || shiftedDashboard[0].clockIn !== "09:00") {
  throw new Error("대시보드를 헤더 이름 기준으로 읽지 못했습니다.");
}
const shiftedGrid = dashboardGrid(
  [
    ["메모", "이름", "출근시간"],
    ["메모값", "김근무", "09:00"],
    ["다른", "김종료", "10:00"],
  ],
  [
    {
      job: "리뷰어",
      name: "김근무",
      status: "근무중",
      clockIn: "09:10",
      clockOut: "-",
      judgedAt: "-",
      corrected: true,
      absent: false,
    },
    {
      job: "멘토",
      name: "김신규",
      status: "미출근",
      clockIn: "-",
      clockOut: "-",
      judgedAt: "-",
      corrected: false,
      absent: false,
    },
  ],
);
if (
  !shiftedGrid ||
  shiftedGrid.rows.length !== 2 ||
  shiftedGrid.rows[0][0] !== "메모값" ||
  shiftedGrid.rows[0][2] !== "09:10" ||
  shiftedGrid.rows[1][1] !== "김신규"
) {
  throw new Error("대시보드 수정이 헤더 열과 다른 칸을 지키지 못했습니다.");
}
if (dashboardGrid([["직무", "상태"]], [])) {
  throw new Error("이름 헤더가 없는 대시보드를 덮어쓰기로 했습니다.");
}
const splitNames = dashboardGrid(
  [
    ["직무", "이름", "회차", "출근시간"],
    ["조교", "송준호A", "6기", "09:00"],
  ],
  [
    { name: "송준호A", job: "수습 연구원", cohort: "1기", clockIn: "-" },
    { name: "송준호A", job: "조교", cohort: "6기", clockIn: "09:10" },
    { name: "송준호A", job: "조교", cohort: "10기", clockIn: "-" },
  ],
);
if (
  !splitNames ||
  splitNames.rows.length !== 3 ||
  splitNames.rows[0][1] !== "송준호A" ||
  splitNames.rows[0][2] !== "6기" ||
  splitNames.rows[0][3] !== "09:10" ||
  splitNames.rows.filter((row) => row[0] === "조교").length !== 2
) {
  throw new Error("직무나 회차가 다른 같은 닉네임을 한 줄로 합쳤습니다.");
}
const rosterColumns = {
  headerRow: 10,
  nameIndex: 1,
  jobIndex: 3,
  cohortIndex: 4,
  phoneIndex: 5,
  statusIndex: 7,
  activeStatus: "근무중",
};
const rosterSheet = Array.from({ length: 9 }, () => ["안내", "예전 이름"]);
rosterSheet.push(["", "이름", "", "지원직무", "회차", "전화번호", "", "근무 상태"]);
rosterSheet.push(["", "김근무", "", "리뷰어", "4기", "01011111111", "", "근무중"]);
rosterSheet.push(["", "김종료", "", "리뷰어", "4기", "01022222222", "", "근무종료"]);
rosterSheet.push(["", "김디자인", "", "디자인 러닝헬퍼", "4기", "01033333333", "", "근무 중"]);
rosterSheet.push(["", "김근무", "", "수습 연구원", "4기", "01044444444", "", "근무중"]);
const unifiedRoster = rosterPeopleFromSheet(rosterSheet, rosterColumns);
if (
  unifiedRoster.length !== 3 ||
  unifiedRoster[0].name !== "김근무" ||
  unifiedRoster[0].job !== "리뷰어" ||
  unifiedRoster[0].phone !== "01011111111" ||
  unifiedRoster[1].job !== "디자인 러닝헬퍼" ||
  unifiedRoster[2].phone !== "01044444444"
) {
  throw new Error("통합 명단에서 근무중 인원과 직무를 읽지 못했습니다.");
}
const shiftedRoster = rosterPeopleFromSheet(
  [
    ["이름", "직무", "근무상태", "회차", "전화번호"],
    ["김이동", "리뷰어", "근무중", "4기", "01055555555"],
  ],
  rosterIndexes({
    headerRow: 1,
    nameColumn: 1,
    jobColumn: 2,
    statusColumn: 3,
    cohortColumn: 4,
    phoneColumn: 5,
    activeStatus: "근무중",
  }),
);
if (shiftedRoster.length !== 1 || shiftedRoster[0].job !== "리뷰어") {
  throw new Error("명단 열 위치 설정으로 사람을 읽지 못했습니다.");
}
const plainHeaderRoster = rosterPeopleFromSheet(
  [
    ["이름", "직무", "상태", "회차", "전화번호"],
    ["송준호", "백수", "근무중", "4기", "01066666666"],
  ],
  rosterIndexes({
    headerRow: 1,
    nameColumn: 1,
    jobColumn: 2,
    statusColumn: 3,
    cohortColumn: 4,
    phoneColumn: 5,
    activeStatus: "근무중",
  }),
);
if (plainHeaderRoster.length !== 1 || plainHeaderRoster[0].name !== "송준호" || plainHeaderRoster[0].job !== "백수") {
  throw new Error("헤더 글자가 달라도 지정한 행과 열에서 사람을 읽지 못했습니다.");
}
const blankServer = createGuildSettings({ roles: ["리뷰어"] });
if (blankServer.sheets.logSpreadsheetId || blankServer.channels.daily || blankServer.roster.nameColumn) {
  throw new Error("새 서버 설정이 비어 있지 않습니다.");
}
const describedBlank = describeGuildSettings(blankServer);
if (!describedBlank.includes("대시보드: 없음") || !describedBlank.includes("명단 열: 없음")) {
  throw new Error("빈 설정을 없음으로 보여 주지 못했습니다.");
}
const parsedLink = parseSheetLink(
  "https://docs.google.com/spreadsheets/d/abc123_DEF/edit?gid=2114634129#gid=2114634129",
);
if (parsedLink?.spreadsheetId !== "abc123_DEF" || parsedLink.sheetId !== 2114634129) {
  throw new Error("시트 링크에서 파일과 탭 번호를 읽지 못했습니다.");
}
if (parseSheetLink("https://docs.google.com/spreadsheets/d/abc123_DEF/edit")) {
  throw new Error("탭 번호가 없는 시트 링크를 통과시켰습니다.");
}
const described = describeGuildSettings({
  channels: { daily: "daily-channel", close: null, absent: null },
  sheets: { logSpreadsheetId: "log", logSheetId: 1 },
  roster: { headerRow: 10, nameColumn: 2, jobColumn: 4, statusColumn: 8, activeStatus: "근무중" },
});
if (!described.includes("daily-channel") || !described.includes("/spreadsheets/d/log/edit?gid=1")) {
  throw new Error("서버 설정 안내가 채널과 시트 주소를 빠뜨렸습니다.");
}

const taskRows = Array.from({ length: 13 }, () => []);
taskRows.push(["", "", "10/12", "10/13", "10/14", "10/15", "10/16", "10/17", "10/18"]);
taskRows.push(["김리뷰", "", "1", "1", "1", "1", "진행중"]);
taskRows.push(["김완료", "", "1", "1", "1", "1", "2"]);
taskRows.push(["김공백", "", "1", "1", "1", "1", ""]);
const taskCache = parseTaskSheet(taskRows, { today: "2026-10-16" });
if (lookupReviewerTask(taskCache, "김리뷰_리뷰어") !== "pending") {
  throw new Error("진행중인 오늘 작업을 마감 가능으로 봤습니다.");
}
if (lookupReviewerTask(taskCache, "김완료") !== "done") {
  throw new Error("1 이상인 오늘 작업을 마감 불가로 봤습니다.");
}
if (lookupReviewerTask(taskCache, "김공백") !== "pending") {
  throw new Error("빈 오늘 작업을 마감 가능으로 봤습니다.");
}
if (taskAllowsClose(0) || taskAllowsClose("0") || !taskAllowsClose("1") || !taskAllowsClose(3)) {
  throw new Error("작업 수량 판정이 1 미만을 통과시켰습니다.");
}
if (decideReviewerClose({ status: "done", readsInWindow: 30 }) !== "allow") {
  throw new Error("캐시에 있는 완료 작업을 읽기 제한 때문에 막았습니다.");
}
if (decideReviewerClose({ status: "pending", readsInWindow: 0 }) !== "refresh") {
  throw new Error("남은 작업이 캐시에 있어도 30회 미만이면 시트를 다시 읽어야 합니다.");
}
if (decideReviewerClose({ status: "pending", readsInWindow: 30 }) !== "block") {
  throw new Error("읽기 30회 이후에는 캐시의 남은 작업으로 막아야 합니다.");
}
if (decideReviewerClose({ status: "missing", readsInWindow: 29 }) !== "refresh") {
  throw new Error("캐시에 없을 때 갱신을 시도하지 않았습니다.");
}
if (decideReviewerClose({ status: "missing", readsInWindow: 30 }) !== "retry") {
  throw new Error("읽기 30회 이후에도 즉시 갱신을 시도했습니다.");
}
if (decideReviewerClose({ status: "unloaded", readsInWindow: 30 }) !== "retry") {
  throw new Error("빈 캐시에서 30회 이후 재시도 안내로 가지 않았습니다.");
}
if (decideSaturatedClose({ status: "pending", cacheLoadedAt: 1, limitMarkedAt: 2, refreshPending: true }) !== "retry") {
  throw new Error("갱신 예약 중에는 남은 작업 안내로 가면 안 됩니다.");
}
if (decideSaturatedClose({ status: "done", cacheLoadedAt: 1, limitMarkedAt: 2, refreshPending: true }) !== "allow") {
  throw new Error("갱신 예약 중에도 이미 끝난 작업을 막았습니다.");
}
if (decideSaturatedClose({ status: "pending", cacheLoadedAt: 5, limitMarkedAt: 2, refreshPending: false }) !== "block") {
  throw new Error("갱신 뒤에 남은 작업을 통과시켰습니다.");
}
if (workMinutes("09:00", "18:30") !== 570 || formatWorkMinutes(570) !== "9:30") {
  throw new Error("출근과 마감 시각의 합산이 맞지 않습니다.");
}
const fridayWeek = weekRange("2026-11-20");
const sundayWeek = weekRange("2026-11-22");
const mondayWeek = weekRange("2026-11-16");
if (
  fridayWeek?.start !== "2026-11-16" ||
  fridayWeek?.end !== "2026-11-22" ||
  sundayWeek?.start !== fridayWeek.start ||
  mondayWeek?.end !== fridayWeek.end
) {
  throw new Error("금주 범위가 월요일부터 일요일이 아닙니다.");
}
const dailyHours = nextWorkHours(null, { kind: "daily", time: "09:00", judgedAt: "2026.11.20 09:00" });
const closedHours = nextWorkHours(dailyHours, { kind: "close", time: "18:30", judgedAt: "2026.11.20 18:30" });
if (closedHours.minutes !== 570 || closedHours.clockIn !== "09:00" || closedHours.clockOut !== "18:30") {
  throw new Error("마감 보고에서 합산시간을 만들지 못했습니다.");
}
const correctedHours = nextWorkHours(closedHours, {
  kind: "correction-daily",
  time: "10:00",
  judgedAt: "2026.11.20 19:00",
});
if (correctedHours.minutes !== 510 || correctedHours.corrected !== true) {
  throw new Error("출근 정정이 합산시간에 반영되지 않았습니다.");
}

const keptHours = dashboardGrid(
  [
    ["이름", "합산시간"],
    ["김근무", "기존"],
  ],
  [{ name: "김근무", job: "리뷰어", status: "근무중", clockIn: "09:00", clockOut: "-", judgedAt: "-", corrected: false, absent: false }],
);
if (!keptHours || keptHours.rows[0][1] !== "기존") {
  throw new Error("합산시간이 없는 메모리 값이 시트 칸을 지웠습니다.");
}
const writtenHours = dashboardGrid(
  [
    ["이름", "합산시간"],
    ["김근무", "기존"],
  ],
  [{ name: "김근무", job: "리뷰어", status: "퇴근", clockIn: "09:00", clockOut: "18:30", judgedAt: "-", corrected: false, absent: false, hours: "9:30" }],
);
if (!writtenHours || writtenHours.rows[0][1] !== "9:30") {
  throw new Error("합산시간 헤더에 계산값을 쓰지 못했습니다.");
}

if (cohortNumber("러닝헬퍼 10기") !== 10 || activeCohortNumber([{ cohort: "3기" }, { cohort: "10기" }]) !== 10) {
  throw new Error("회차 번호를 가장 큰 값으로 고르지 못했습니다.");
}
if (nextNickname("홍길동", ["홍길동A", "홍길동C"]) !== "홍길동D") {
  throw new Error("빠진 글자를 다시 붙였습니다.");
}
const parsedQuery = parseTableQuery("(닉네임=송준호A 또는 닉네임=송준호B) 그리고 회차=1기");
if (parsedQuery.tree?.type !== "and" || parsedQuery.tree.left?.type !== "or" || parsedQuery.tree.right?.column !== "회차") {
  throw new Error("표 조회 조건을 읽지 못했습니다.");
}
if (!parseTableQuery("닉네임").error) {
  throw new Error("등호가 없는 조회 조건을 통과시켰습니다.");
}
const recordsDir = fs.mkdtempSync(path.join(os.tmpdir(), "report-bot-records-"));
try {
  const records = openRecords(path.join(recordsDir, "records.sqlite"));
  const named = records.syncRosterPeople("guild", [
    { name: "김근무", job: "리뷰어", cohort: "4기", phone: "010-3333-3333" },
    { name: "김종료", job: "멘토", cohort: "4기", phone: "01077777777" },
    { name: "홍길동", job: "리뷰어", cohort: "3기", phone: "01011111111" },
    { name: "홍길동", job: "리뷰어", cohort: "4기", phone: "01011111111" },
    { name: "홍길동", job: "리뷰어", cohort: "4기", phone: "01022222222" },
  ]);
  if (named[0].name !== "김근무" || named[2].name !== "홍길동" || named[3].name !== "홍길동A" || named[4].name !== "홍길동B") {
    throw new Error("동명이인에게 글자를 붙이지 못했습니다.");
  }
  const kept = records.syncRosterPeople("guild", [
    { name: "홍길동", job: "리뷰어", cohort: "4기", phone: "01022222222" },
    { name: "홍길동", job: "리뷰어", cohort: "4기", phone: "01088888888" },
  ]);
  if (kept[0].name !== "홍길동B" || kept[1].name !== "홍길동C") {
    throw new Error("기존 글자를 유지하지 못했거나 빠진 글자를 다시 썼습니다.");
  }
  const activeRoster = records.syncRosterPeople("guild", [
    { name: "김근무", job: "리뷰어", cohort: "4기", phone: "01033333333" },
    { name: "홍길동", job: "리뷰어", cohort: "4기", phone: "01011111111" },
    { name: "홍길동", job: "리뷰어", cohort: "3기", phone: "01011111111" },
  ]);
  if (
    activeRoster[0].name !== "김근무" ||
    records.findReporter("guild", { nickname: "홍길동", job: "리뷰어" })?.cohort !== "4기" ||
    records.findReporter("guild", { nickname: "홍길동A", job: "리뷰어" })?.cohort !== "4기"
  ) {
    throw new Error("현재 명단의 마지막 회차로 닉네임을 찾지 못했습니다.");
  }
  records.recordReport({
    guildId: "guild",
    name: "김근무",
    job: "리뷰어",
    reportedAt: "2026.11.20 09:00",
    reportType: "일일 업무 보고",
    content: "작업",
    workDate: "2026-11-20",
    clockTime: "09:00",
    messageUrl: "https://discord.com/1",
    reportDate: "2026.11.20 09:00",
    kind: "daily",
    judgedAt: "2026.11.20 09:00",
  });
  const openDay = records.hoursForDate("guild", "2026-11-20");
  if (openDay.length !== 1 || openDay[0].minutes != null || openDay[0].clockIn !== "09:00") {
    throw new Error("업무보고만 있을 때 합산시간을 만들었습니다.");
  }
  records.recordReport({
    guildId: "guild",
    name: "김근무",
    job: "리뷰어",
    reportedAt: "2026.11.20 18:30",
    reportType: "일일 마감 보고",
    content: "마감",
    workDate: "2026-11-20",
    clockTime: "18:30",
    messageUrl: "https://discord.com/2",
    reportDate: "2026.11.20 18:30",
    kind: "close",
    judgedAt: "2026.11.20 18:30",
  });
  const summed = records.hoursForDate("guild", "2026-11-20");
  const logs = records.workLogs("guild", "2026-11-20");
  if (summed[0].minutes !== 570 || logs.length !== 2) {
    throw new Error("마감 보고의 근무로그와 합산시간이 저장되지 않았습니다.");
  }
  const people = records.listPeople("guild");
  const working = people.find((person) => person.name === "김근무");
  const ended = people.find((person) => person.name === "김종료");
  if (!working?.active || working.nickname !== "김근무" || ended?.active) {
    throw new Error("명단 시트 기준으로 수강생 목록을 갱신하지 못했습니다.");
  }
  const mixed = records.listTable("guild", "person", "(닉네임=김근무 또는 닉네임=김종료) 그리고 회차=4기");
  if (mixed.rows?.length !== 2) {
    throw new Error("또는와 그리고를 섞은 조회가 맞지 않습니다.");
  }
  const queried = records.listTable("guild", "person", "닉네임=김근무, 상태=활성");
  const missed = records.listTable("guild", "person", "닉네임=없는사람");
  const unknown = records.listTable("guild", "person", "나이=1");
  if (queried.rows?.length !== 1 || missed.rows?.length !== 0 || !unknown.error) {
    throw new Error("표 조건 조회가 닉네임과 상태를 거르지 못했습니다.");
  }
  records.recordReport({
    guildId: "guild",
    name: "김근무",
    job: "리뷰어",
    reportedAt: "2026.11.16 09:00",
    reportType: "일일 업무 보고",
    content: "월요일",
    workDate: "2026-11-16",
    clockTime: "09:00",
    messageUrl: "",
    reportDate: "2026.11.16 09:00",
    kind: "daily",
    judgedAt: "2026.11.16 09:00",
  });
  const mondayClose = records.recordReport({
    guildId: "guild",
    name: "김근무",
    job: "리뷰어",
    reportedAt: "2026.11.16 18:00",
    reportType: "일일 마감 보고",
    content: "월요일 마감",
    workDate: "2026-11-16",
    clockTime: "18:00",
    messageUrl: "",
    reportDate: "2026.11.16 18:00",
    kind: "close",
    judgedAt: "2026.11.16 18:00",
  });
  records.recordReport({
    guildId: "guild",
    name: "김근무",
    job: "리뷰어",
    reportedAt: "2026.11.15 09:00",
    reportType: "일일 업무 보고",
    content: "지난주",
    workDate: "2026-11-15",
    clockTime: "09:00",
    messageUrl: "",
    reportDate: "2026.11.15 09:00",
    kind: "daily",
    judgedAt: "2026.11.15 09:00",
  });
  records.recordReport({
    guildId: "guild",
    name: "김근무",
    job: "리뷰어",
    reportedAt: "2026.11.15 10:00",
    reportType: "일일 마감 보고",
    content: "지난주 마감",
    workDate: "2026-11-15",
    clockTime: "10:00",
    messageUrl: "",
    reportDate: "2026.11.15 10:00",
    kind: "close",
    judgedAt: "2026.11.15 10:00",
  });
  const week = records.weekHoursForDate("guild", "2026-11-20");
  if (
    mondayClose?.weekMinutes !== 1110 ||
    week[0]?.minutes !== 1110 ||
    formatWeekHours(1110) !== "18시 30분" ||
    formatWeekHours(0) !== "00시 00분"
  ) {
    throw new Error("월요일부터 일요일까지 근무시간을 합치지 못했습니다.");
  }
  const shown = applyStoredHours(
    [
      {
        name: summed[0].name,
        job: summed[0].job,
        cohort: summed[0].cohort,
        status: "미출근",
        clockIn: "-",
        clockOut: "-",
        judgedAt: "-",
        corrected: false,
        absent: false,
      },
    ],
    summed,
    week,
  );
  if (shown[0].status !== "퇴근" || shown[0].clockIn !== "09:00" || shown[0].hours !== "9:30" || shown[0].weekHours !== "18시 30분") {
    throw new Error("대시보드가 저장된 합산시간을 읽지 못했습니다.");
  }
  const weekGrid = dashboardGrid(
    [
      ["이름", "금주 근무시간"],
      ["김근무", ""],
    ],
    [shown[0]],
  );
  if (!weekGrid || weekGrid.rows[0][1] !== "18시 30분") {
    throw new Error("금주 근무시간 칸에 주간 합계를 쓰지 못했습니다.");
  }
} finally {
  fs.rmSync(recordsDir, { recursive: true, force: true });
}
const mixedDir = fs.mkdtempSync(path.join(os.tmpdir(), "report-bot-mixed-"));
try {
  const mixed = openRecords(path.join(mixedDir, "records.sqlite"));
  mixed.syncRosterPeople("guild", [
    { name: "송준호", job: "수습 연구원", cohort: "1기", phone: "01001010101" },
    { name: "송준호", job: "조교", cohort: "6기", phone: "01012345678" },
    { name: "송준호", job: "조교", cohort: "10기", phone: "00012345678" },
  ]);
  const trainee = mixed.findReporter("guild", { nickname: "송준호", job: "수습 연구원" });
  const assistant = mixed.findReporter("guild", { nickname: "송준호", job: "조교" });
  const assistantLetter = mixed.findReporter("guild", { nickname: "송준호A", job: "조교" });
  if (trainee?.cohort !== "1기" || assistant?.cohort !== "10기" || assistantLetter?.cohort !== "10기") {
    throw new Error("다른 직무의 높은 회차 때문에 닉네임을 놓쳤습니다.");
  }
  const doubled = mixed.syncRosterPeople("guild", [
    { name: "송준호", job: "조교", cohort: "10기", phone: "00012345678" },
    { name: "송준호", job: "조교", cohort: "10기", phone: "00099999999" },
  ]);
  if (doubled[0].name !== "송준호A" || doubled[1].name !== "송준호B" || mixed.findReporter("guild", { nickname: "송준호", job: "조교" })) {
    throw new Error("같은 직무와 회차의 동명이인에게 글자를 붙이지 못했습니다.");
  }
} finally {
  fs.rmSync(mixedDir, { recursive: true, force: true });
}

console.log("확인 완료");
