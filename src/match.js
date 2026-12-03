export const JOB_ROLE_PREFIX = "러닝헬퍼 - ";

export function displayNameKey(discordName) {
  const nickname = discordName.trim();
  const underscore = nickname.indexOf("_");
  return (underscore === -1 ? nickname : nickname.slice(0, underscore)).trim();
}

export function jobFromRoles(roleNames) {
  const jobs = [
    ...new Set(
      roleNames
        .map((name) => String(name ?? ""))
        .filter((name) => name.startsWith(JOB_ROLE_PREFIX))
        .map((name) => name.slice(JOB_ROLE_PREFIX.length).trim())
        .filter(Boolean),
    ),
  ];
  if (jobs.length === 0) {
    return { status: "missing" };
  }
  if (jobs.length > 1) {
    return { status: "ambiguous", jobs };
  }
  return { status: "found", job: jobs[0] };
}

export function discordIdentity(discordName, job = "") {
  const text = String(discordName ?? "").trim();
  const underscore = text.indexOf("_");
  if (underscore <= 0) {
    return null;
  }
  const nickname = text.slice(0, underscore).trim();
  const resolvedJob = String(job ?? "").trim();
  if (!nickname || !resolvedJob) {
    return null;
  }
  return { nickname, job: resolvedJob };
}

export function baseNameOf(nickname) {
  const match = String(nickname ?? "").trim().match(/^(.*[^A-Za-z])([A-Z]+)$/);
  return match ? match[1] : String(nickname ?? "").trim();
}

export function nameKey(discordName) {
  return displayNameKey(discordName).toLowerCase();
}

export function matchScore(discordName, rosterName) {
  const key = nameKey(discordName);
  const name = rosterName.trim().toLowerCase();
  if (!key || !name) {
    return 0;
  }
  return key === name ? 2 : 0;
}

export function pickPerson(discordName, people, job = "", cohort = "") {
  const wantedJob = String(job ?? "").trim();
  const wantedCohort = String(cohort ?? "").trim();
  const scored = people
    .map((person, index) => ({ index, score: matchScore(discordName, person.name), person }))
    .filter(
      (person) =>
        person.score > 0 &&
        (!wantedJob || person.person.job === wantedJob) &&
        (!wantedCohort || String(person.person.cohort ?? "") === wantedCohort),
    )
    .sort((left, right) => right.score - left.score);

  if (scored.length === 0) {
    return { status: "not_found" };
  }

  const best = scored[0].score;
  const winners = scored.filter((person) => person.score === best);
  if (winners.length > 1) {
    return { status: "ambiguous" };
  }
  return { status: "found", index: winners[0].index };
}
