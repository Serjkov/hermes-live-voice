import { createHash } from "node:crypto";
import { fingerprint, models, silero } from "./models.mjs";
import { cosine, makeCentroid } from "../../src/adapters/outbound/speaker-id/embedding.mjs";

const policyVersion = 1;
const adaptiveWindows = ["1.5", "2.5", "4"];
const maxGridValues = 20;

export function makeGallery(profiles) {
  return models.map(({ id }) => [id, profiles.flatMap((profile) => {
    const vectors = profile.samples.map(({ embeddings }) => embeddings[id]).filter(Boolean);
    const vector = makeCentroid(vectors);
    return vector ? [{ id: profile.id, name: profile.name, vector }] : [];
  })]);
}

function getCandidates(embedding, gallery) {
  if (!embedding) return [];
  return gallery.map(({ id, name, vector }) => ({
    id, name, score: cosine(vector, embedding),
  })).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, 2);
}

function durationGroup(seconds) {
  if (seconds === 0) return "no-speech";
  if (seconds <= 0.5) return "≤0.5";
  if (seconds <= 0.75) return "0.5–0.75";
  if (seconds <= 1) return "0.75–1";
  if (seconds <= 1.5) return "1–1.5";
  if (seconds <= 2) return "1.5–2";
  if (seconds <= 2.5) return "2–2.5";
  if (seconds <= 4) return "2.5–4";
  if (seconds < 6) return "4–6";
  return seconds <= 10 ? "6–10" : ">10";
}

export function scoreTrial(trial, gallery) {
  const galleries = new Map(gallery);
  return trial.analysis.rows.filter(({ window }) => window === "full" || trial.kind === "long")
    .map(({ embedding, ...row }) => {
      const [top1 = null, top2 = null] = getCandidates(embedding, galleries.get(row.model) ?? []);
      const group = row.window === "full" ? `${trial.kind}:${durationGroup(row.speechSeconds)}` : `prefix:${row.window}`;
      return {
        ...row, group, expectedId: trial.profileId, trialId: trial.id,
        top1, top2, margin: top2 ? top1.score - top2.score : null,
        hasEmbedding: Boolean(embedding),
      };
    });
}

function grid(values) {
  const sorted = [...new Set(values)].sort((a, b) => a - b);
  if (sorted.length <= maxGridValues) return sorted;
  return Array.from({ length: maxGridValues }, (_, index) =>
    sorted[Math.floor(index * (sorted.length - 1) / (maxGridValues - 1))]);
}

function accepts(row, rule) {
  return Boolean(rule && row.top2 && row.top1.score >= rule.score && row.margin >= rule.margin && row.margin > 0);
}

function fitRule(rows) {
  const eligible = rows.filter(({ top2 }) => top2);
  const correct = eligible.filter(({ top1, expectedId }) => top1.id === expectedId);
  const wrong = eligible.filter(({ top1, expectedId }) => top1.id !== expectedId);
  const guests = eligible.filter(({ expectedId }) => expectedId === null).length;
  if (!correct.length || !guests) return null;

  let best = null;
  for (const score of grid(correct.map(({ top1 }) => top1.score))) {
    for (const margin of grid(correct.map((row) => row.margin))) {
      const rule = { score, margin };
      if (wrong.some((row) => accepts(row, rule))) continue;
      const accepted = correct.filter((row) => accepts(row, rule)).length;
      if (accepted && (!best || accepted > best.accepted ||
          (accepted === best.accepted && (score > best.score || (score === best.score && margin > best.margin))))) {
        best = { ...rule, accepted, eligible: eligible.length, guests };
      }
    }
  }
  return best;
}

function groupByRule(rows) {
  return Map.groupBy(rows, (row) => `${row.model}/${row.group}`);
}

function getRevision(profiles, trials) {
  const payload = {
    policyVersion, fingerprint,
    catalog: profiles.map(({ id, samples }) => [id, samples.map((sample) => sample.id)]),
    calibration: trials.filter(({ split }) => split === "calibration").map(({ id }) => id).sort(),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function fitPolicy(profiles, trials) {
  const gallery = makeGallery(profiles);
  const rows = trials.filter(({ split }) => split === "calibration").flatMap((trial) => scoreTrial(trial, gallery));
  const rules = Object.fromEntries([...groupByRule(rows)].map(([key, group]) => [key, fitRule(group)]));
  return { version: policyVersion, createdAt: new Date().toISOString(), revision: getRevision(profiles, trials), rules };
}

export function isCurrentPolicy(policy, profiles, trials) {
  return Boolean(policy && policy.revision === getRevision(profiles, trials));
}

function decide(row, rule) {
  const { top1, top2, hasEmbedding } = row;
  if (!hasEmbedding) return "insufficient_speech";
  if (!top1) return "no_gallery";
  if (!top2) return "insufficient_gallery";
  if (!rule) return "uncalibrated";
  return accepts(row, rule) ? "identified" : "unknown";
}

function addDecision(rows, policy) {
  return rows.map((row) => {
    const state = decide(row, policy?.rules[`${row.model}/${row.group}`]);
    return { ...row, state, identifiedId: state === "identified" ? row.top1.id : null };
  });
}

function summarize(rows) {
  const known = rows.filter(({ expectedId }) => expectedId !== null);
  const guests = rows.filter(({ expectedId }) => expectedId === null);
  const correct = known.filter(({ identifiedId, expectedId }) => identifiedId === expectedId).length;
  const confusion = known.filter(({ identifiedId, expectedId }) => identifiedId && identifiedId !== expectedId).length;
  const falseAccepts = guests.filter(({ identifiedId }) => identifiedId).length;
  const decidedKnown = known.filter(({ state }) => state === "identified" || state === "unknown").length;
  const decidedGuests = guests.filter(({ state }) => state === "identified" || state === "unknown").length;
  const medianEmbeddingMs = percentile(rows.filter(({ hasEmbedding }) => hasEmbedding).map(({ embeddingMs }) => embeddingMs), 0.5);
  return {
    known: known.length, guests: guests.length, decidedKnown, decidedGuests, correct, confusion, falseAccepts,
    missedKnown: known.length - correct - confusion,
    uncalibrated: rows.filter(({ state }) => state === "uncalibrated").length,
    insufficient: rows.filter(({ state }) => state.startsWith("insufficient") || state === "no_gallery").length,
    fpir: decidedGuests ? falseAccepts / guests.length : null,
    accuracy: decidedKnown ? correct / known.length : null,
    medianEmbeddingMs,
    medianAudioSeconds: percentile(rows.filter(({ identifiedId }) => identifiedId).map(({ audioSeconds }) => audioSeconds), 0.5),
  };
}

function summarizeByRule(rows) {
  return Object.fromEntries([...groupByRule(rows)].map(([key, group]) => [key, summarize(group)]));
}

function simulateAdaptive(rows) {
  const available = adaptiveWindows.map((window) => rows.find((row) => row.window === window)).filter(Boolean);
  const full = rows.find((row) => row.window === "full");
  if (full.speechSeconds < 4 && full.speechSeconds !== available.at(-1)?.speechSeconds) available.push(full);
  const accepted = available.find(({ identifiedId }) => identifiedId);
  const last = accepted ?? available.at(-1) ?? full;
  return {
    ...last, window: "adaptive", group: `${full.group.split(":")[0]}:adaptive`,
    embeddingMs: available.slice(0, available.indexOf(last) + 1).reduce((sum, row) => sum + row.embeddingMs, 0),
    chosenWindow: accepted?.window ?? null,
  };
}

function compareAdaptive(results) {
  const tests = results.filter(({ split, kind }) => split === "test" && kind === "long");
  return models.flatMap(({ id }) => ["2.5", "4"].map((window) => {
    const pairs = tests.flatMap((trial) => {
      const fixed = trial.rows.find((row) => row.model === id && row.window === window);
      return fixed ? [[fixed, trial.adaptive.find((row) => row.model === id)]] : [];
    });
    const adaptive = pairs.map(([, row]) => row);
    return {
      model: id, fixedWindow: window, sameTrialCount: pairs.length,
      fixed: summarize(pairs.map(([row]) => row)), adaptive: summarize(adaptive),
      acceptedAt: Object.fromEntries([...Map.groupBy(adaptive.filter(({ identifiedId }) => identifiedId),
        ({ chosenWindow }) => chosenWindow)].map(([key, rows]) => [key, rows.length])),
    };
  }));
}

export function buildReport(profiles, trials, savedPolicy) {
  const gallery = makeGallery(profiles);
  const policy = isCurrentPolicy(savedPolicy, profiles, trials) ? savedPolicy : null;
  const results = trials.map((trial) => {
    const rows = addDecision(scoreTrial(trial, gallery), policy);
    const adaptive = [...Map.groupBy(rows, ({ model }) => model).values()].map(simulateAdaptive);
    const { analysis, fingerprint: _, hash, ...metadata } = trial;
    return { ...metadata, wallSeconds: analysis.wallSeconds, vadMs: analysis.vadMs,
      workerMs: analysis.workerMs, elapsedMs: analysis.elapsedMs, rows, adaptive };
  });
  const summary = Object.fromEntries(["calibration", "test"].map((split) => {
    const rows = results.filter((trial) => trial.split === split).flatMap(({ rows, adaptive }) => [...rows, ...adaptive]);
    return [split, summarizeByRule(rows)];
  }));
  const testConditions = results.filter(({ split }) => split === "test").flatMap(({ rows, adaptive, conditions }) =>
    [...rows, ...adaptive].map((row) => ({ ...row, conditions })));
  const testByCondition = Object.fromEntries(["distance", "background", "delivery"].map((field) => [
    field, Object.fromEntries([...Map.groupBy(testConditions, (row) => row.conditions[field])].map(([value, rows]) =>
      [value, summarizeByRule(rows)])),
  ]));
  return {
    version: policyVersion, models, silero, fingerprint, policy, hasStalePolicy: Boolean(savedPolicy && !policy),
    profiles: profiles.map(({ id, name, samples }) => ({ id, name, sampleCount: samples.length })),
    summary, testByCondition, adaptiveComparison: compareAdaptive(results), results,
  };
}

export function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}
