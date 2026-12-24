import type {
  ChatProcessState,
  ChatSession,
  PendingTimer,
  ClosedReason,
  Cursor,
  InitialReview,
  Interrupted,
  NeedsYouEvent,
  PendingQuestion,
  Outcome,
  ProviderName,
  ResultStatus,
  Run,
  RunError,
  RunStatus,
  RunSubAgents,
  TeamsStatus,
  Trigger,
  Watch,
  WatchKind,
  WatchState,
  WorkflowType,
} from '../domain/types';

type Row = Record<string, unknown>;

function parseJson<T>(value: unknown): T | null {
  return value === null || value === undefined ? null : (JSON.parse(value as string) as T);
}

export function toWatch(row: unknown): Watch {
  const r = row as Row;
  return {
    id: r.id as number,
    kind: r.kind as WatchKind,
    targetUrl: r.target_url as string,
    normalizedTarget: r.normalized_target as string,
    repository: r.repository as string,
    title: r.title as string,
    name: (r.name ?? null) as string | null,
    state: r.state as WatchState,
    instructions: r.instructions as string | null,
    intervalMs: r.interval_ms as number | null,
    model: r.model as string | null,
    agent: r.agent as string | null,
    initialReview: r.initial_review as InitialReview | null,
    mrSourceBranch: r.mr_source_branch as string | null,
    cursor: parseJson<Cursor>(r.cursor_json),
    nextCheckAt: r.next_check_at as number | null,
    checkFailures: r.check_failures as number,
    needsYouReason: r.needs_you_reason as string | null,
    needsYouSince: r.needs_you_since as number | null,
    needsYouRunId: r.needs_you_run_id as number | null,
    precheckInstructions: r.precheck_instructions as string | null,
    precheckScript: r.precheck_script as string | null,
    precheckOutput: r.precheck_output as string | null,
    precheckProblem: r.precheck_problem as string | null,
    lastCheckSkipped: r.last_check_skipped === 1,
    skippedCheckAt: (r.skipped_check_at ?? null) as number | null,
    resolutionNote: r.resolution_note as string | null,
    closedReason: r.closed_reason as ClosedReason | null,
    closedAt: r.closed_at as number | null,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

export function toRun(row: unknown): Run {
  const r = row as Row;
  return {
    id: r.id as number,
    watchId: r.watch_id as number | null,
    workflowType: r.workflow_type as WorkflowType,
    repository: r.repository as string,
    status: r.status as RunStatus,
    trigger: r.trigger as Trigger,
    priority: r.priority as number,
    provider: r.provider as ProviderName,
    reason: r.reason as string,
    adhocPrompt: r.adhoc_prompt as string | null,
    ticketKey: r.ticket_key as string | null,
    ticketTitle: r.ticket_title as string | null,
    extraInstructions: r.extra_instructions as string | null,
    sessionId: r.session_id as string | null,
    parentRunId: r.parent_run_id as number | null,
    branchedFromRunId: r.branched_from_run_id as number | null,
    branchContext: r.branch_context as string | null,
    chatSessionId: (r.chat_session_id ?? null) as number | null,
    reviewUnresolved: r.review_unresolved === 1,
    model: r.model as string,
    agent: r.agent as string | null,
    resolvedAgent: (r.resolved_agent ?? null) as string | null,
    agentSource: (r.agent_source ?? null) as 'db' | 'file' | null,
    agentHash: (r.agent_hash ?? null) as string | null,
    subAgents: parseJson<RunSubAgents>(r.sub_agents_json),
    queuedAt: r.queued_at as number,
    startedAt: r.started_at as number | null,
    endedAt: r.ended_at as number | null,
    pid: r.pid as number | null,
    cancelRequestedAt: r.cancel_requested_at as number | null,
    exitCode: r.exit_code as number | null,
    resultStatus: r.result_status as ResultStatus | null,
    outcome: r.outcome as Outcome | null,
    summary: r.summary as string | null,
    error: parseJson<RunError>(r.error_json),
    interrupted: r.interrupted as Interrupted | null,
    closedAt: r.closed_at as number | null,
    cursorCandidate: parseJson<Cursor>(r.cursor_candidate_json),
    branch: r.branch as string | null,
    promptPath: r.prompt_path as string | null,
    transcriptPath: r.transcript_path as string | null,
    resultPath: r.result_path as string | null,
  };
}

export function toNeedsYouEvent(row: unknown): NeedsYouEvent {
  const r = row as Row;
  return {
    id: r.id as number,
    watchId: r.watch_id as number,
    runId: r.run_id as number | null,
    reason: r.reason as string,
    createdAt: r.created_at as number,
    teamsStatus: r.teams_status as TeamsStatus,
    teamsError: r.teams_error as string | null,
  };
}

function chatMode(value: unknown): 'interactive' {
  // Only Interactive Chats have a row; anything else is corrupt data.
  if (value !== 'interactive') throw new Error(`Unexpected chat_sessions.mode: ${String(value)}`);
  return value;
}

export function toPendingQuestion(row: unknown): PendingQuestion | null {
  const r = row as Row;
  if (r.question_text === null || r.question_text === undefined) return null;
  return {
    text: r.question_text as string,
    options: r.question_options_json === null ? null : (JSON.parse(r.question_options_json as string) as string[]),
    source: r.question_source as 'automator' | 'native',
    requestId: r.question_request_id as string,
    runId: r.question_run_id as number | null,
    askedAt: r.question_asked_at as number,
    expiresAt: r.question_expires_at as number,
    expiredAt: r.question_expired_at as number | null,
  };
}

function toPendingTimer(r: Row): PendingTimer | null {
  if (r.timer_fire_at === null || r.timer_fire_at === undefined) return null;
  return {
    fireAt: r.timer_fire_at as number,
    message: r.timer_message as string,
    createdAt: r.timer_created_at as number,
  };
}

export function toChatSession(row: unknown): ChatSession {
  const r = row as Row;
  return {
    id: r.id as number,
    mode: chatMode(r.mode),
    repository: r.repository as string,
    provider: r.provider as ProviderName,
    model: r.model as string,
    agent: r.agent as string | null,
    providerSessionId: r.provider_session_id as string | null,
    createdAt: r.created_at as number,
    lastActivityAt: r.last_activity_at as number,
    closeRequestedAt: r.close_requested_at as number | null,
    closedAt: r.closed_at as number | null,
    processState: r.process_state as ChatProcessState,
    pid: r.pid as number | null,
    copyPath: r.copy_path as string | null,
    mcpNonce: r.mcp_nonce as string | null,
    question: toPendingQuestion(r),
    timer: toPendingTimer(r),
  };
}
