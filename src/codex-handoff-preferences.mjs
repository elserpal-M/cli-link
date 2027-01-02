import { isDeepStrictEqual } from "node:util";
import { cliPreferenceArgs, validateCliPreferences } from "./cli-preferences.mjs";
import { ownedIdleHandoffTurn } from "./codex-live-control.mjs";
import { verifyFirstTurnParity, settledHandoffTurn } from "./codex-handoff-parity.mjs";

const profileIds = Object.freeze({
  "read-only": ":read-only", "workspace-write": ":workspace", "danger-full-access": ":danger-full-access",
});
const reviewers = new Set(["user", "auto_review"]);
const fingerprint = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const present = value => typeof value === "string" && value.length > 0;
const fields = (value, names) => value != null && Object.keys(value).length === names.length
  && names.every(name => Object.hasOwn(value, name));
const deny = reason => ({ eligible: false, reason });

function sameSession(value, record) {
  return value?.terminalId === record.id && value.runId === record.runId && value.sessionId === record.nativeSessionId;
}

function sameTurn(value, record, turn) {
  return sameSession(value, record) && value.turnId === turn.id && value.cwd === record.cwd;
}

function policy(value, modes) {
  return fields(value, ["mode", "fingerprint"]) && modes.includes(value.mode) && fingerprint(value.fingerprint);
}

function complete(settings) {
  return fields(settings, ["model", "effort", "sandbox", "approvalPolicy", "approvalsReviewer", "profileId",
    "approvalFingerprint", "network", "fileSystem"])
    && present(settings.sandbox) && Object.hasOwn(profileIds, settings.sandbox) && profileIds[settings.sandbox] === settings.profileId
    && present(settings.model) && !settings.model.startsWith("-") && present(settings.effort)
    && present(settings.approvalPolicy) && reviewers.has(settings.approvalsReviewer)
    && fingerprint(settings.approvalFingerprint)
    && policy(settings.network, ["restricted", "enabled"])
    && policy(settings.fileSystem, [settings.sandbox === "danger-full-access" ? "unrestricted" : "restricted"]);
}

// Internal contract for the owner of the live server and launcher. Evidence must
// describe effective native settings. The policy fingerprints must cover the
// complete resolved approval rules, network rules (including proxy policy), and
// filesystem rules (including roots, exclusions and the enforcement backend).
// A profile label, rollout projection, or fingerprint of raw config is insufficient.
export function planCodexHandoffPreferences(record, { native, current, limitStop, observationStartedAt, now = Date.now() } = {}) {
  if (record?.agentType !== "codex" || ![record.id, record.runId, record.nativeSessionId, record.cwd].every(present))
    return deny("native_settings_identity_unconfirmed");
  const turn = native?.turn;
  if (!sameSession(native, record) || native.queueEmpty !== true || !ownedIdleHandoffTurn(record, turn)
    || !settledHandoffTurn(turn, limitStop) || !Number.isFinite(turn.completedAt)
    || !Number.isFinite(observationStartedAt) || !Number.isFinite(now) || turn.completedAt > now)
    return deny("native_settings_identity_unconfirmed");

  if (current?.source !== "owned_live_effective_settings") return deny("native_settings_unconfirmed");
  if (!sameTurn(current, record, turn)) return deny("native_settings_identity_unconfirmed");
  if (!Number.isFinite(current.observedAt) || current.observedAt < Math.max(observationStartedAt, turn.completedAt)
    || current.observedAt > now) return deny("native_settings_stale");
  if (!complete(current.settings)) return deny("native_settings_unsupported");

  const { model, effort, sandbox, approvalPolicy, approvalsReviewer } = current.settings;
  try {
    const preferences = validateCliPreferences("codex", { model, effort, sandbox, approvalPolicy });
    return { eligible: true, preferences, args: ["--model", model, ...cliPreferenceArgs("codex", preferences),
      "-c", `approvals_reviewer=${JSON.stringify(approvalsReviewer)}`] };
  } catch (error) {
    if (["invalid_request", "unsupported_approval_policy"].includes(error.code)) return deny("native_settings_unsupported");
    throw error;
  }
}

// candidate.identity must bind the exact executable, argument vector, home,
// configuration and execution environment that the launcher will use. The
// resolver must attest that identity before stop or any model call. The caller
// must repeat the live observation under its final commit guard.
export function checkCodexHandoffPreferences(record, input = {}) {
  const plan = planCodexHandoffPreferences(record, input);
  if (!plan.eligible) return plan;

  const { native, current, candidate, target, now = Date.now() } = input;
  if (!fingerprint(candidate?.identity) || candidate.cwd !== record.cwd || !isDeepStrictEqual(candidate.preferenceArgs, plan.args)
    || target?.source !== "native_resolved_launch_settings" || target.launchIdentity !== candidate.identity
    || !sameTurn(target, record, native.turn)) return deny("candidate_settings_unconfirmed");
  if (!Number.isFinite(target.observedAt) || target.observedAt < current.observedAt || target.observedAt > now)
    return deny("candidate_settings_stale");
  if (!complete(target.settings)) return deny("candidate_settings_unsupported");

  const reasons = {
    model: "model_changed", effort: "effort_changed", sandbox: "sandbox_changed",
    approvalPolicy: "approval_policy_changed", approvalsReviewer: "approvals_reviewer_changed",
    approvalFingerprint: "approval_rules_changed", network: "network_rules_changed", fileSystem: "filesystem_rules_changed",
  };
  for (const [key, reason] of Object.entries(reasons)) {
    if (!isDeepStrictEqual(current.settings[key], target.settings[key])) return deny(reason);
  }
  return plan;
}

function project({ source, settings }) {
  const values = { model: settings.model, effort: settings.effort,
    sandbox_policy: { type: settings.sandbox, profileId: settings.profileId },
    approval_policy: { mode: settings.approvalPolicy, fingerprint: settings.approvalFingerprint },
    approvals_reviewer: settings.approvalsReviewer, file_system: settings.fileSystem, network: settings.network };
  return { ...values, sources: Object.fromEntries(Object.keys(values).map(key => [key, source])) };
}

// The launcher plan cannot stand in for a live observation after applying settings.
export function targetSettingsMatch(record, proof, { sourceEffective, launchIdentity, observedAfter, now }) {
  return proof?.source === "owned_live_effective_settings" && sameSession(proof, record)
    && proof.controlId === record.nativeControl.id && proof.cwd === record.cwd && proof.launchIdentity === launchIdentity
    && Number.isFinite(observedAfter) && Number.isFinite(now) && Number.isFinite(proof.observedAt)
    && proof.observedAt >= observedAfter && proof.observedAt <= now && complete(proof.settings)
    && verifyFirstTurnParity(sourceEffective, project(proof)).ok;
}

// Project just the seven effective settings after verifying their source,
// observation time, exact turn and launcher. Keep raw paths and arguments local.
export function resolveHandoffParity(record, input) {
  const plan = checkCodexHandoffPreferences(record, input);
  if (!plan.eligible) return plan;
  return { sourceEffective: project(input.current), targetLaunch: project(input.target),
    launchIdentity: input.candidate.identity };
}

// Only the built-in native profiles can be reproduced with CLI flags. Bind the
// loaded policy (including resolved roots/exclusions), managed requirements,
// enforcement backend and proxy configuration, not just the sandbox label.
// No history, overrides, model input or new thread is requested here.
export async function observeManagedSettings(record, request, digest) {
  const threadId = record.nativeSessionId;
  const idle = value => value?.id === threadId && value.cwd === record.cwd && value.status?.type === "idle" && !value.archived;
  const unsupported = () => { throw new Error("native_settings_unconfirmed"); };
  const before = await request("thread/read", { threadId, includeTurns: false });
  if (before.partial || !idle(before.thread)) unsupported();
  const live = await request("thread/resume", { threadId, excludeTurns: true });
  if (live.partial || !idle(live.thread) || live.cwd !== record.cwd) unsupported();
  const launch = await request("config/read", { cwd: record.cwd, includeLayers: false });
  const managed = await request("configRequirements/read", {});
  if (launch.partial || managed.partial) unsupported();
  const { config } = launch, { requirements } = managed;
  const sandbox = { readOnly: "read-only", workspaceWrite: "workspace-write", dangerFullAccess: "danger-full-access" }[live.sandbox?.type];
  const profileId = profileIds[sandbox], reviewer = live.approvalsReviewer;
  if (!profileId || requirements === undefined || !config || config.permissions || config.default_permissions
    || live.permissionProfile != null && live.permissionProfile.id !== profileId
    || config.sandbox_mode !== sandbox || config.approval_policy !== live.approvalPolicy
    || config.model !== live.model || config.model_reasoning_effort !== live.reasoningEffort
    || (config.approvals_reviewer ?? "user") !== reviewer || !reviewers.has(reviewer)) unsupported();
  const unrestricted = sandbox === "danger-full-access";
  if (!unrestricted && typeof live.sandbox.networkAccess !== "boolean"
    || sandbox === "workspace-write" && !Array.isArray(live.sandbox.writableRoots)) unsupported();
  // Derive the new built-in profile from the native launch configuration,
  // independently of the live sandbox. Reject unrepresentable custom access,
  // roots or backend overrides rather than relabelling the current policy.
  const workspace = config.sandbox_workspace_write ?? {};
  const planned = unrestricted ? { type: "dangerFullAccess" }
    : sandbox === "read-only" ? { type: "readOnly", networkAccess: config.sandbox_read_only?.network_access ?? false }
    : { type: "workspaceWrite", networkAccess: workspace.network_access ?? false,
      writableRoots: workspace.writable_roots ?? [], excludeTmpdirEnvVar: workspace.exclude_tmpdir_env_var ?? false,
      excludeSlashTmp: workspace.exclude_slash_tmp ?? false };
  const access = sandbox === "read-only" ? "access" : "readOnlyAccess";
  if (Object.hasOwn(live.sandbox, access)) planned[access] = { type: "fullAccess" };
  if (!isDeepStrictEqual(live.sandbox, planned) || live.fileSystemSandboxPolicy != null || live.networkProxy != null) unsupported();
  const policy = (effective, approvalPolicy, approvalsReviewer) => {
    const rules = [effective, profileId, requirements, config.windows, config.features, record.cwd];
    return { sandbox, profileId, approvalPolicy, approvalsReviewer,
      approvalFingerprint: digest([approvalPolicy, approvalsReviewer, requirements, config.rules, config.approvals]),
      network: { mode: unrestricted || effective.networkAccess ? "enabled" : "restricted",
        fingerprint: digest([...rules, config.network, config.proxy]) },
      fileSystem: { mode: unrestricted ? "unrestricted" : "restricted", fingerprint: digest(rules) } };
  };
  const settings = { model: live.model, effort: live.reasoningEffort, ...policy(live.sandbox, live.approvalPolicy, reviewer) };
  const resolved = { model: config.model, effort: config.model_reasoning_effort,
    ...policy(planned, config.approval_policy, config.approvals_reviewer ?? "user") };
  if (!complete(settings) || !complete(resolved)) unsupported();
  return { settings, resolved };
}
