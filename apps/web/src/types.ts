import type { Permission } from "@opspilot/core";

export type Role = "tenant_admin" | "agent" | "employee";

export type User = {
  id: string;
  email: string;
  displayName: string;
  isPlatformAdmin: boolean;
};

export type Membership = {
  id: string;
  slug: string;
  name: string;
  role: Role;
  permissions: Permission[];
};

export type Team = { id: string; slug: string; name: string; lead_user_id?: string | null };
export type Category = {
  id: string;
  slug: string;
  name: string;
  default_team_id: string | null;
  default_priority_id: string | null;
};
export type Priority = { id: string; key: string; label: string; rank: number; color: string };
export type Status = {
  id: string;
  key: string;
  label: string;
  stage: string;
  sort_order: number;
  pauses_sla?: boolean;
};

export type CustomField = {
  id: string;
  key: string;
  label: string;
  type: "text" | "textarea" | "number" | "date" | "select" | "multiselect" | "checkbox";
  required: boolean;
  visibility: "public" | "internal";
  options: string[];
  applies_to_category_id: string | null;
  sort_order: number;
};

export type Agent = {
  id: string;
  name: string;
  role: Role;
  team_ids: string[];
};

export type RoutingRule = {
  id: string;
  name: string;
  conditions: unknown;
  team_id: string;
  sort_order: number;
  version: number;
};

export type TenantSettings = {
  timezone: string;
  ticket_prefix: string;
  reopen_window_days: number;
  auto_close_days: number;
  branding: Record<string, unknown>;
  config_version: number;
  business_hours_start?: string;
  business_hours_end?: string;
  business_days?: number[];
};

export type NotificationTemplate = {
  id: string;
  key: string;
  subject: string;
  body: string;
  is_active: boolean;
  updated_at: string;
};

export type SlaPolicy = {
  id: string;
  name: string;
  priority_id: string | null;
  category_id: string | null;
  response_minutes: number;
  resolution_minutes: number;
  business_hours_only?: boolean;
  is_active: boolean;
};

export type CannedResponse = {
  id: string;
  title: string;
  shortcut: string;
  body: string;
  is_active: boolean;
};

export type EscalationPolicy = {
  id: string;
  name: string;
  sla_kind: "response" | "resolution";
  threshold_percent: number;
  target_type: "manager" | "team_lead" | "team";
  target_team_id: string | null;
  is_active: boolean;
};

export type Holiday = { holiday_on: string; name: string };

export type EmailSettings = {
  outbound_configured: boolean;
  smtp_host: string | null;
  smtp_port: number;
  smtp_secure: boolean;
  from_address: string | null;
  inbound_domain: string | null;
};

export type Config = {
  teams: Team[];
  categories: Category[];
  priorities: Priority[];
  statuses: Status[];
  custom_fields: CustomField[];
  routing_rules: RoutingRule[];
  agents: Agent[];
  settings: TenantSettings | null;
  holidays?: Holiday[];
  sla_policies: SlaPolicy[];
  canned_responses?: CannedResponse[];
  escalation_policies?: EscalationPolicy[];
  email?: EmailSettings;
};

export type Ticket = {
  tenant_id: string;
  id: string;
  number: string;
  subject: string;
  description: string;
  requester_id: string;
  assignee_id: string | null;
  team_id: string | null;
  category_id: string;
  priority_id: string;
  status_id: string;
  custom_fields: Record<string, unknown>;
  resolution_summary: string | null;
  pending_reason: string | null;
  version: number;
  reopened_count: number;
  first_responded_at: string | null;
  resolved_at: string | null;
  closed_at: string | null;
  sla_policy_id: string | null;
  sla_response_due_at: string | null;
  sla_resolution_due_at: string | null;
  sla_response_breached_at: string | null;
  sla_resolution_breached_at: string | null;
  sla_response_warning_at?: string | null;
  sla_resolution_warning_at?: string | null;
  sla_response_warn_due_at?: string | null;
  sla_resolution_warn_due_at?: string | null;
  sla_paused_at: string | null;
  pending_chaser_sent_at?: string | null;
  merged_into_ticket_id?: string | null;
  created_at: string;
  updated_at: string;
  status_key: string;
  status_label: string;
  status_stage: string;
  category_name: string;
  priority_key: string;
  priority_label: string;
  priority_rank: number;
  requester_name: string;
  assignee_name: string | null;
  team_name: string | null;
};

export type TicketComment = {
  id: string;
  body: string;
  visibility: "public" | "internal";
  author_name: string;
  channel?: "email" | "web";
  created_at: string;
};

export type StatusHistory = {
  created_at: string;
  from_label: string | null;
  to_label: string;
  actor_role: string;
  actor_name: string | null;
  reason: string | null;
};

export type AssignmentHistory = {
  created_at: string;
  actor_role: string;
  actor_name: string | null;
  source: string;
  to_assignee_name: string | null;
  to_team_name: string | null;
};

export type TicketUpdate = {
  created_at: string;
  actor_role: string;
  actor_name: string | null;
  action?: string;
  after?: Record<string, unknown> | null;
  before?: Record<string, unknown> | null;
};

export type Transition = {
  toStatusId: string;
  key: string;
  label: string;
  stage: string;
  requiresAssignee: boolean;
  requiresSummary: boolean;
  requiresReason: boolean;
};

export type TicketLinkType =
  | "relates_to"
  | "duplicates"
  | "duplicated_by"
  | "blocks"
  | "blocked_by"
  | "causes"
  | "caused_by"
  | "merged_into"
  | "merged_from";

export type TicketLink = {
  id: string;
  link_type: TicketLinkType;
  linked_ticket_id: string;
  linked_ticket_number: number;
  linked_ticket_subject: string;
  linked_ticket_status: string;
  linked_ticket_stage: string;
  created_at: string;
};

export type Attachment = {
  id: string;
  filename: string;
  content_type: string;
  size: number;
  uploader_id: string;
  uploader_name: string;
  created_at: string;
};

export type TicketDetail = Ticket & {
  source?: "email" | "web";
  comments: TicketComment[];
  history: StatusHistory[];
  assignments: AssignmentHistory[];
  updates: TicketUpdate[];
  attachments: Attachment[];
  allowed_transitions: Transition[];
  links?: TicketLink[];
  merged_into?: { id: string; number: number; subject: string } | null;
  participants?: { id: string; display_name: string; email: string }[];
};

export type TicketList = {
  items: Ticket[];
  total: number;
  page: number;
  pageSize: number;
};

export type AuditEntry = {
  id: string;
  action: string;
  entity_type: string;
  entity_id: string;
  actor_id: string | null;
  actor_role: string;
  actor_name: string | null;
  before: unknown;
  after: unknown;
  correlation_id: string;
  created_at: string;
};

export type AuditLog = {
  items: AuditEntry[];
  total: number;
  page: number;
  pageSize: number;
  entity_types: string[];
};

export type TenantUser = {
  id: string;
  email: string;
  name: string;
  role: Role;
  is_active: boolean;
  team_ids: string[];
  custom_role_id: string | null;
  custom_role_name: string | null;
  manager_user_id: string | null;
  created_at: string;
};

export type CustomRole = {
  id: string;
  name: string;
  base_role: Role;
  permissions: string[];
  member_count: number;
  created_at: string;
};

export type PendingInvitation = {
  id: string;
  email: string;
  role: Role;
  team_ids: string[];
  expires_at: string;
  created_at: string;
};

export type SessionInfo = {
  id: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  user_agent: string | null;
  ip: string | null;
  is_current: boolean;
};

export type InvitationInfo = {
  email: string;
  role: Role;
  tenantName: string;
  tenantSlug: string;
  existingUser: boolean;
};

export type PlatformTenant = {
  id: string;
  slug: string;
  name: string;
  status: "active" | "suspended";
  created_at: string;
  member_count: number;
  ticket_count: number;
  pending_invitations: number;
};

export type ReportBucket = { label: string; count: number };

export type ReportSummary = {
  total: number;
  open: number;
  unassigned: number;
  sla_breached: number;
  sla_met?: number;
  sla_still_running?: number;
  sla_compliance_percent?: number;
  resolved_week: number;
  created_period: number;
  avg_resolution_hours: number;
  avg_response_minutes: number;
};

export type ReportTrendPoint = { day: string; created: number; resolved: number };

export type ReportFeedback = {
  rating: number;
  comment: string | null;
  submitted_at: string;
  number: number;
  subject: string;
  requester_name: string;
};

export type Report = {
  periodDays: number;
  summary: ReportSummary;
  by_status: (ReportBucket & { stage: string })[];
  by_priority: (ReportBucket & { color: string })[];
  by_team: ReportBucket[];
  by_category?: ReportBucket[];
  trend: ReportTrendPoint[];
  csat: { average: number; responses: number; comments: number };
  recent_feedback: ReportFeedback[];
};

export type FeedbackInfo = {
  ticketNumber: number;
  ticketSubject: string;
  tenantName: string;
  submitted: boolean;
  rating: number | null;
  comment: string | null;
};

export type AiProviderType = "gemini" | "groq" | "openai" | "openrouter" | "ollama" | "vllm";

export type AiStatus = {
  enabled: boolean;
  source: "override" | "tenant_byok" | "server_default" | "disabled";
  provider: string;
  model: string;
  auto_triage_on_create: boolean;
  max_runs_per_hour: number;
  daily_token_cap: number;
};

export type AiTenantSettings = {
  ai_enabled: boolean;
  provider: AiProviderType;
  model: string;
  base_url: string | null;
  embedding_model: string | null;
  has_api_key: boolean;
  key_last4: string | null;
  auto_triage_on_create: boolean;
  max_runs_per_hour: number;
  daily_token_cap: number;
  server_default_available: boolean;
  server_default_provider: string;
  server_default_model: string;
  updated_at: string | null;
};

export type AiKnowledgeCitation = {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  documentVersion: number;
  sourceType: "runbook" | "architecture" | "troubleshooting" | "incident_report" | "canned_response";
  sectionTitle: string | null;
  content: string;
  semanticScore: number;
  keywordScore: number;
  fusedScore: number;
  citationKey: string;
};

export type AiDocument = {
  id: string;
  title: string;
  source_type: AiKnowledgeCitation["sourceType"];
  source_ref: string | null;
  version: number;
  status: "pending" | "indexed" | "failed";
  metadata: Record<string, unknown>;
  error: string | null;
  created_at: string;
  updated_at: string;
  chunk_count?: number;
  embedded_chunk_count?: number;
};

export type AiDocumentChunk = {
  id: string;
  document_id: string;
  chunk_index: number;
  section_title: string | null;
  content: string;
  token_count: number;
  has_embedding: boolean;
  created_at: string;
};

export type AiTicketAssistResult = {
  summary: string;
  severity: "low" | "medium" | "high" | "critical";
  categoryKey: string;
  prioritySuggestion: string;
  confidence: number;
  missingInformation: string[];
  nextSteps: string[];
  draftReply: string;
};

export type AiTicketAssist = {
  id: string;
  ticket_id: string;
  trigger_source: "manual" | "auto";
  status: "completed" | "failed";
  provider: string;
  model: string;
  result: AiTicketAssistResult | null;
  citations: AiKnowledgeCitation[];
  input_tokens: number;
  output_tokens: number;
  latency_ms: number;
  estimated_cost_usd: string | number;
  human_feedback: "helpful" | "inaccurate" | null;
  human_feedback_at: string | null;
  error: string | null;
  created_at: string;
};
