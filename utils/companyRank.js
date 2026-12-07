const EMPLOYEE_RANGES = [
  { size: "10,001+",       rank: "A" },
  { size: "5,001–10,000",  rank: "B" },
  { size: "1,001–5,000",   rank: "C" },
  { size: "501–1,000",     rank: "D" },
  { size: "201–500",       rank: "E" },
  { size: "51–200",        rank: "F" },
  { size: "11–50",         rank: "G" },
  { size: "1–10",          rank: "H" },
  { size: "NA",            rank: "NA" },
];

const norm = (s) => String(s ?? "").trim().replace(/[-—]/g, "–");

function resolveCompanySize(input) {
  const v = norm(input);
  if (v === "") return { size: null, rank: null };
  const hit = EMPLOYEE_RANGES.find((r) => norm(r.size).toUpperCase() === v.toUpperCase());
  return hit ? { size: hit.size, rank: hit.rank } : null;
}

module.exports = { EMPLOYEE_RANGES, resolveCompanySize };
