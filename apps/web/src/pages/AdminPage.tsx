import { useEffect, useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { api, del, errorMessage, humanize, patch, post, put } from "../api.js";
import { useAuth } from "../auth.js";
import { EmptyState, ErrorAlert, PageHeader, PageSkeleton } from "../components.js";
import { AiSettingsSection } from "../components/AiSettingsSection.js";
import { Select, useConfirm, useToast } from "../ui.js";
import type {
  CannedResponse,
  Category,
  Config,
  CustomField,
  NotificationTemplate,
  EscalationPolicy,
  Priority,
  RoutingRule,
  SlaPolicy,
  Team,
} from "../types.js";

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50);
}

const WEEKDAYS = [
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" },
  { value: 7, label: "Sun" },
];

function fieldKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 60);
}

export function AdminPage() {
  const { tenantSlug = "" } = useParams();
  const { memberships } = useAuth();
  const membership = memberships.find((item) => item.slug === tenantSlug);
  const canManage = membership?.permissions.includes("config.manage") ?? false;
  const confirm = useConfirm();
  const toast = useToast();
  const [config, setConfig] = useState<Config | null>(null);
  const [templates, setTemplates] = useState<NotificationTemplate[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);

  const [teamName, setTeamName] = useState("");
  const [teamSlug, setTeamSlug] = useState("");
  const [teamLead, setTeamLead] = useState("");
  const [categoryName, setCategoryName] = useState("");
  const [categorySlug, setCategorySlug] = useState("");
  const [categoryTeam, setCategoryTeam] = useState("");
  const [categoryPriority, setCategoryPriority] = useState("");
  const [priorityLabel, setPriorityLabel] = useState("");
  const [priorityKey, setPriorityKey] = useState("");
  const [priorityRank, setPriorityRank] = useState("5");
  const [priorityColor, setPriorityColor] = useState("gray");
  const [slaName, setSlaName] = useState("");
  const [slaPriority, setSlaPriority] = useState("");
  const [slaCategory, setSlaCategory] = useState("");
  const [slaResponse, setSlaResponse] = useState("60");
  const [slaResolution, setSlaResolution] = useState("480");
  const [slaBusinessHours, setSlaBusinessHours] = useState(false);

  const [escalationName, setEscalationName] = useState("");
  const [escalationKind, setEscalationKind] = useState<"response" | "resolution">("response");
  const [escalationThreshold, setEscalationThreshold] = useState("80");
  const [escalationTargetType, setEscalationTargetType] = useState<"manager" | "team_lead" | "team">(
    "manager",
  );
  const [escalationTeam, setEscalationTeam] = useState("");
  const [editingEscalationId, setEditingEscalationId] = useState("");

  const [holidayDate, setHolidayDate] = useState("");
  const [holidayName, setHolidayName] = useState("");

  const [fieldLabel, setFieldLabel] = useState("");
  const [fieldKeyValue, setFieldKeyValue] = useState("");
  const [fieldType, setFieldType] = useState("text");
  const [fieldVisibility, setFieldVisibility] = useState("internal");
  const [fieldRequired, setFieldRequired] = useState(false);
  const [fieldOptions, setFieldOptions] = useState("");
  const [fieldCategory, setFieldCategory] = useState("");

  const [ruleName, setRuleName] = useState("");
  const [ruleCategory, setRuleCategory] = useState("");
  const [ruleTeam, setRuleTeam] = useState("");

  const [editingTeamId, setEditingTeamId] = useState("");
  const [editingCategoryId, setEditingCategoryId] = useState("");
  const [editingPriorityId, setEditingPriorityId] = useState("");
  const [editingFieldId, setEditingFieldId] = useState("");
  const [editingRuleId, setEditingRuleId] = useState("");
  const [editingSlaId, setEditingSlaId] = useState("");
  const [editingCannedId, setEditingCannedId] = useState("");

  const [cannedTitle, setCannedTitle] = useState("");
  const [cannedShortcut, setCannedShortcut] = useState("");
  const [cannedBody, setCannedBody] = useState("");

  const [settingsTimezone, setSettingsTimezone] = useState("UTC");
  const [settingsPrefix, setSettingsPrefix] = useState("OPS");
  const [settingsReopenDays, setSettingsReopenDays] = useState("14");
  const [settingsAutoCloseDays, setSettingsAutoCloseDays] = useState("7");
  const [settingsBhStart, setSettingsBhStart] = useState("09:00");
  const [settingsBhEnd, setSettingsBhEnd] = useState("17:00");
  const [settingsBhDays, setSettingsBhDays] = useState<number[]>([1, 2, 3, 4, 5]);

  useEffect(() => {
    let cancelled = false;
    api<Config>(`/t/${tenantSlug}/config`)
      .then((next) => {
        if (cancelled) return;
        setConfig(next);
        setCategoryTeam(next.teams.find((team) => team.slug === "service-desk")?.id ?? next.teams[0]?.id ?? "");
        setRuleCategory(next.categories[0]?.id ?? "");
        setRuleTeam(next.teams[0]?.id ?? "");
        setSlaPriority(next.priorities[0]?.id ?? "");
        setSettingsTimezone(next.settings?.timezone ?? "UTC");
        setSettingsPrefix(next.settings?.ticket_prefix ?? "OPS");
        setSettingsReopenDays(String(next.settings?.reopen_window_days ?? 14));
        setSettingsAutoCloseDays(String(next.settings?.auto_close_days ?? 7));
        setSettingsBhStart(next.settings?.business_hours_start ? next.settings.business_hours_start.slice(0, 5) : "09:00");
        setSettingsBhEnd(next.settings?.business_hours_end ? next.settings.business_hours_end.slice(0, 5) : "17:00");
        setSettingsBhDays(
          next.settings?.business_days?.length ? next.settings.business_days : [1, 2, 3, 4, 5],
        );
      })
      .catch((caught) => {
        if (!cancelled) setError(errorMessage(caught));
      });
    return () => {
      cancelled = true;
    };
  }, [tenantSlug, refresh]);

  useEffect(() => {
    let cancelled = false;
    api<{ items: NotificationTemplate[] }>(`/t/${tenantSlug}/notification-templates`)
      .then((next) => {
        if (!cancelled) setTemplates(next.items);
      })
      .catch((caught) => {
        if (!cancelled) setError(errorMessage(caught));
      });
    return () => {
      cancelled = true;
    };
  }, [tenantSlug, refresh]);

  if (!config) return <PageSkeleton rows={5} cols={4} label="Loading configuration" />;

  async function run(action: () => Promise<unknown>, message: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await action();
      toast.success(message);
      setRefresh((value) => value + 1);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  function submitTeam(event: FormEvent): void {
    event.preventDefault();
    const body = { name: teamName, slug: teamSlug || slugify(teamName), leadUserId: teamLead || null };
    void run(
      () => (editingTeamId ? patch(`/t/${tenantSlug}/teams/${editingTeamId}`, body) : post(`/t/${tenantSlug}/teams`, body)),
      editingTeamId ? "Team updated." : "Team created.",
    ).then(() => {
      setTeamName("");
      setTeamSlug("");
      setTeamLead("");
      setEditingTeamId("");
    });
  }

  function submitCategory(event: FormEvent): void {
    event.preventDefault();
    const body = {
      name: categoryName,
      slug: categorySlug || slugify(categoryName),
      defaultTeamId: categoryTeam || null,
      defaultPriorityId: categoryPriority || null,
    };
    void run(
      () =>
        editingCategoryId
          ? patch(`/t/${tenantSlug}/categories/${editingCategoryId}`, body)
          : post(`/t/${tenantSlug}/categories`, body),
      editingCategoryId ? "Category updated." : "Category created.",
    ).then(() => {
      setCategoryName("");
      setCategorySlug("");
      setEditingCategoryId("");
      setCategoryPriority("");
    });
  }

  function submitPriority(event: FormEvent): void {
    event.preventDefault();
    const body = {
      key: priorityKey || slugify(priorityLabel),
      label: priorityLabel,
      rank: Number(priorityRank),
      color: priorityColor,
    };
    void run(
      () =>
        editingPriorityId
          ? patch(`/t/${tenantSlug}/priorities/${editingPriorityId}`, body)
          : post(`/t/${tenantSlug}/priorities`, body),
      editingPriorityId ? "Priority updated." : "Priority created.",
    ).then(() => {
      setPriorityLabel("");
      setPriorityKey("");
      setEditingPriorityId("");
    });
  }

  function submitSla(event: FormEvent): void {
    event.preventDefault();
    const body = {
      name: slaName,
      priorityId: slaPriority || null,
      categoryId: slaCategory || null,
      responseMinutes: Number(slaResponse),
      resolutionMinutes: Number(slaResolution),
      businessHoursOnly: slaBusinessHours,
    };
    void run(
      () =>
        editingSlaId
          ? patch(`/t/${tenantSlug}/sla-policies/${editingSlaId}`, body)
          : post(`/t/${tenantSlug}/sla-policies`, body),
      editingSlaId ? "SLA policy updated." : "SLA policy created.",
    ).then(() => {
      setSlaName("");
      setSlaBusinessHours(false);
      setEditingSlaId("");
    });
  }

  function submitEscalation(event: FormEvent): void {
    event.preventDefault();
    const body = {
      name: escalationName,
      slaKind: escalationKind,
      thresholdPercent: Number(escalationThreshold),
      targetType: escalationTargetType,
      targetTeamId: escalationTargetType === "team" ? escalationTeam || null : null,
    };
    void run(
      () =>
        editingEscalationId
          ? patch(`/t/${tenantSlug}/escalation-policies/${editingEscalationId}`, body)
          : post(`/t/${tenantSlug}/escalation-policies`, body),
      editingEscalationId ? "Escalation policy updated." : "Escalation policy created.",
    ).then(() => {
      setEscalationName("");
      setEscalationThreshold("80");
      setEditingEscalationId("");
      setEscalationTeam("");
    });
  }

  function submitHoliday(event: FormEvent): void {
    event.preventDefault();
    void run(
      () => post(`/t/${tenantSlug}/holidays`, { date: holidayDate, name: holidayName }),
      "Holiday saved.",
    ).then(() => {
      setHolidayDate("");
      setHolidayName("");
    });
  }

  function submitField(event: FormEvent): void {
    event.preventDefault();
    const options = fieldOptions
      .split(",")
      .map((option) => option.trim())
      .filter(Boolean);
    const body = {
      label: fieldLabel,
      type: fieldType,
      required: fieldRequired,
      visibility: fieldVisibility,
      options,
      appliesToCategoryId: fieldCategory || null,
      sortOrder: 100,
    };
    void run(
      () =>
        editingFieldId
          ? patch(`/t/${tenantSlug}/custom-fields/${editingFieldId}`, body)
          : post(`/t/${tenantSlug}/custom-fields`, {
              ...body,
              key: fieldKeyValue || fieldKey(fieldLabel),
            }),
      editingFieldId ? "Custom field updated." : "Custom field created.",
    ).then(() => {
      setFieldLabel("");
      setFieldKeyValue("");
      setFieldOptions("");
      setFieldRequired(false);
      setEditingFieldId("");
    });
  }

  function submitRule(event: FormEvent): void {
    event.preventDefault();
    void run(
      () =>
        editingRuleId
          ? patch(`/t/${tenantSlug}/routing-rules/${editingRuleId}`, {
              name: ruleName,
              teamId: ruleTeam,
            })
          : post(`/t/${tenantSlug}/routing-rules`, {
              name: ruleName,
              teamId: ruleTeam,
              sortOrder: 0,
              conditions: {
                all: [{ field: "category_id", op: "eq", value: ruleCategory }],
              },
            }),
      editingRuleId ? "Routing rule updated." : "Routing rule created.",
    ).then(() => {
      setRuleName("");
      setEditingRuleId("");
    });
  }

  function submitSettings(event: FormEvent): void {
    event.preventDefault();
    void run(
      () =>
        patch(`/t/${tenantSlug}/settings`, {
          timezone: settingsTimezone,
          ticketPrefix: settingsPrefix,
          reopenWindowDays: Number(settingsReopenDays),
          autoCloseDays: Number(settingsAutoCloseDays),
          businessHoursStart: settingsBhStart,
          businessHoursEnd: settingsBhEnd,
          businessDays: settingsBhDays,
        }),
      "Workspace settings updated.",
    );
  }

  function submitCanned(event: FormEvent): void {
    event.preventDefault();
    const body = {
      title: cannedTitle,
      shortcut: cannedShortcut,
      body: cannedBody,
    };
    void run(
      () =>
        editingCannedId
          ? patch(`/t/${tenantSlug}/canned-responses/${editingCannedId}`, body)
          : post(`/t/${tenantSlug}/canned-responses`, body),
      editingCannedId ? "Canned response updated." : "Canned response created.",
    ).then(() => {
      setCannedTitle("");
      setCannedShortcut("");
      setCannedBody("");
      setEditingCannedId("");
    });
  }

  function editCanned(canned: CannedResponse): void {
    setEditingCannedId(canned.id);
    setCannedTitle(canned.title);
    setCannedShortcut(canned.shortcut);
    setCannedBody(canned.body);
  }

  function deactivate(path: string, label: string): void {
    void confirm({
      title: `Deactivate ${label}?`,
      body: "Existing tickets keep their history, but this option will no longer be offered on new work.",
      confirmLabel: "Deactivate",
      tone: "danger",
    }).then((confirmed) => {
      if (confirmed) void run(() => del(path), `${label} deactivated.`);
    });
  }

  function removeHoliday(date: string, name: string): void {
    void confirm({
      title: `Remove ${name}?`,
      body: "SLA clocks will use the regular business calendar for that date.",
      confirmLabel: "Remove",
      tone: "danger",
    }).then((confirmed) => {
      if (confirmed) void run(() => del(`/t/${tenantSlug}/holidays/${date}`), "Holiday removed.");
    });
  }

  function editTeam(team: Team): void {
    setEditingTeamId(team.id);
    setTeamName(team.name);
    setTeamSlug(team.slug);
    setTeamLead(team.lead_user_id ?? "");
  }

  function editCategory(category: Category): void {
    setEditingCategoryId(category.id);
    setCategoryName(category.name);
    setCategorySlug(category.slug);
    setCategoryTeam(category.default_team_id ?? "");
    setCategoryPriority(category.default_priority_id ?? "");
  }

  function editPriority(priority: Priority): void {
    setEditingPriorityId(priority.id);
    setPriorityLabel(priority.label);
    setPriorityKey(priority.key);
    setPriorityRank(String(priority.rank));
    setPriorityColor(priority.color);
  }

  function editField(field: CustomField): void {
    setEditingFieldId(field.id);
    setFieldLabel(field.label);
    setFieldKeyValue(field.key);
    setFieldType(field.type);
    setFieldVisibility(field.visibility);
    setFieldRequired(field.required);
    setFieldOptions(field.options.join(", "));
    setFieldCategory(field.applies_to_category_id ?? "");
  }

  function editRule(rule: RoutingRule): void {
    setEditingRuleId(rule.id);
    setRuleName(rule.name);
    setRuleTeam(rule.team_id);
  }

  function editSla(policy: SlaPolicy): void {
    setEditingSlaId(policy.id);
    setSlaName(policy.name);
    setSlaPriority(policy.priority_id ?? "");
    setSlaCategory(policy.category_id ?? "");
    setSlaResponse(String(policy.response_minutes));
    setSlaResolution(String(policy.resolution_minutes));
    setSlaBusinessHours(Boolean(policy.business_hours_only));
  }

  function editEscalation(policy: EscalationPolicy): void {
    setEditingEscalationId(policy.id);
    setEscalationName(policy.name);
    setEscalationKind(policy.sla_kind);
    setEscalationThreshold(String(policy.threshold_percent));
    setEscalationTargetType(policy.target_type);
    setEscalationTeam(policy.target_team_id ?? "");
  }

  const teamNameById = new Map(config.teams.map((team) => [team.id, team.name]));
  const agentNameById = new Map(config.agents.map((agent) => [agent.id, agent.name]));
  const priorityNameById = new Map(config.priorities.map((priority) => [priority.id, priority.label]));
  const categoryNameById = new Map(config.categories.map((category) => [category.id, category.name]));

  return (
    <div className="stack-lg">
      <PageHeader eyebrow="Tenant administration" title="Workspace configuration">
        <p className="muted">
          Configuration version {config.settings?.config_version ?? 1}. Changes are audited and scoped to this tenant.
        </p>
      </PageHeader>

      <ErrorAlert message={error} />

      {!canManage && (
        <div className="callout info">
          <strong>Read-only reviewer mode</strong>
          <p>
            Workspace settings, SLA policies, routing rules, and notification templates are displayed in read-only inspection mode. Modifications require the config.manage permission.
          </p>
        </div>
      )}

      <nav className="admin-subnav" aria-label="Configuration navigation">
        <a href="#settings">Settings</a>
        <a href="#teams">Teams</a>
        <a href="#categories">Categories</a>
        <a href="#priorities">Priorities</a>
        <a href="#sla-policies">SLA policies</a>
        <a href="#escalations">Escalations</a>
        <a href="#holidays">Holidays</a>
        <a href="#routing-rules">Routing rules</a>
        <a href="#custom-fields">Custom fields</a>
        <a href="#canned-responses">Canned responses</a>
        <a href="#smtp">SMTP & Inbound</a>
        <a href="#notifications">Templates</a>
        <a href="#ai-assistant">AI Assistant</a>
      </nav>

      <section className="card" id="settings">
        <h2>Workspace settings</h2>
        <form className="form-grid" onSubmit={submitSettings}>
          <fieldset disabled={!canManage} style={{ border: "none", padding: 0, margin: 0, display: "contents" }}>
            <label>
              Timezone
              <input value={settingsTimezone} onChange={(event) => setSettingsTimezone(event.target.value)} required />
            </label>
            <label>
              Ticket prefix
              <input
                value={settingsPrefix}
                onChange={(event) => setSettingsPrefix(event.target.value.toUpperCase())}
                maxLength={10}
                required
              />
            </label>
            <label>
              Reopen window (days)
              <input
                type="number"
                min={0}
                value={settingsReopenDays}
                onChange={(event) => setSettingsReopenDays(event.target.value)}
                required
              />
            </label>
            <label>
              Auto-close after (days)
              <input
                type="number"
                min={0}
                value={settingsAutoCloseDays}
                onChange={(event) => setSettingsAutoCloseDays(event.target.value)}
                required
              />
            </label>
            <label>
              Business hours start
              <input
                type="time"
                value={settingsBhStart}
                onChange={(event) => setSettingsBhStart(event.target.value)}
                required
              />
            </label>
            <label>
              Business hours end
              <input
                type="time"
                value={settingsBhEnd}
                onChange={(event) => setSettingsBhEnd(event.target.value)}
                required
              />
            </label>
            <p className="form-note span-2">
              Business hours use the workspace timezone and apply to SLA policies marked business hours only.
            </p>
            <fieldset className="field-group span-2">
              <legend>Business days</legend>
              {WEEKDAYS.map((day) => {
                const checked = settingsBhDays.includes(day.value);
                return (
                  <label className="check-row" key={day.value}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!canManage || (checked && settingsBhDays.length === 1)}
                      onChange={(event) =>
                        setSettingsBhDays((current) =>
                          event.target.checked
                            ? [...current, day.value].sort((a, b) => a - b)
                            : current.filter((value) => value !== day.value),
                        )
                      }
                    />
                    {day.label}
                  </label>
                );
              })}
            </fieldset>
          </fieldset>
          <div className="form-actions span-2">
            {canManage ? (
              <button className="button secondary" disabled={busy}>
                Save settings
              </button>
            ) : (
              <span className="badge subtle">Read-only preview</span>
            )}
          </div>
        </form>
      </section>

      <div className="admin-section-divider">
        <div className="eyebrow">Organization</div>
        <h3>Teams & Categories</h3>
      </div>

      <section className="card" id="teams">
        <div className="admin-split" style={!canManage ? { gridTemplateColumns: "1fr" } : undefined}>
          <div className="admin-split-col">
            <div className="admin-split-head">
              <h2>Teams</h2>
              <span className="badge subtle">{config.teams.length}</span>
            </div>
            {config.teams.length === 0 ? (
              <EmptyState title="No teams" />
            ) : (
              <ul className="config-list">
                {config.teams.map((team) => (
                  <li key={team.id}>
                    <div>
                      <strong>{team.name}</strong>
                      <span className="muted small">
                        {team.slug}
                        {team.lead_user_id ? ` · Lead: ${agentNameById.get(team.lead_user_id) ?? "Unknown"}` : " · No lead"}
                      </span>
                    </div>
                    <ConfigActions
                      onEdit={() => editTeam(team)}
                      onRemove={() => deactivate(`/t/${tenantSlug}/teams/${team.id}`, team.name)}
                      canManage={canManage}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
          {canManage && (
            <div className="admin-split-col admin-split-form">
              <h2>{editingTeamId ? "Edit team" : "Add a team"}</h2>
              <form className="form-grid" onSubmit={submitTeam}>
                <label>
                  Name
                  <input
                    value={teamName}
                    onChange={(event) => {
                      setTeamName(event.target.value);
                      setTeamSlug(slugify(event.target.value));
                    }}
                    required
                  />
                </label>
                <label>
                  Slug
                  <input value={teamSlug} onChange={(event) => setTeamSlug(event.target.value)} required />
                </label>
                <label className="span-2">
                  Team lead
                  <Select
                    ariaLabel="Team lead"
                    value={teamLead}
                    onChange={setTeamLead}
                    options={[
                      { value: "", label: "No lead" },
                      ...config.agents.map((agent) => ({ value: agent.id, label: agent.name })),
                    ]}
                  />
                </label>
                <div className="form-actions span-2">
                  <button className="button secondary" disabled={busy}>
                    {editingTeamId ? "Update team" : "Create team"}
                  </button>
                  {editingTeamId && (
                    <button type="button" className="button ghost" onClick={() => { setEditingTeamId(""); setTeamName(""); setTeamSlug(""); setTeamLead(""); }}>
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            </div>
          )}
        </div>
      </section>

      <section className="card" id="categories">
        <div className="admin-split" style={!canManage ? { gridTemplateColumns: "1fr" } : undefined}>
          <div className="admin-split-col">
            <div className="admin-split-head">
              <h2>Categories</h2>
              <span className="badge subtle">{config.categories.length}</span>
            </div>
            {config.categories.length === 0 ? (
              <EmptyState title="No categories" />
            ) : (
              <ul className="config-list">
                {config.categories.map((category) => (
                  <li key={category.id}>
                    <div>
                      <strong>{category.name}</strong>
                      <span className="muted small">
                        {[
                          category.default_team_id ? teamNameById.get(category.default_team_id) : "No default team",
                          category.default_priority_id
                            ? priorityNameById.get(category.default_priority_id)
                            : "No default priority",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </div>
                    <ConfigActions
                      onEdit={() => editCategory(category)}
                      onRemove={() => deactivate(`/t/${tenantSlug}/categories/${category.id}`, category.name)}
                      canManage={canManage}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
          {canManage && (
            <div className="admin-split-col admin-split-form">
              <h2>{editingCategoryId ? "Edit category" : "Add a category"}</h2>
              <form className="form-grid" onSubmit={submitCategory}>
                <label>
                  Name
                  <input
                    value={categoryName}
                    onChange={(event) => {
                      setCategoryName(event.target.value);
                      setCategorySlug(slugify(event.target.value));
                    }}
                    required
                  />
                </label>
                <label>
                  Slug
                  <input value={categorySlug} onChange={(event) => setCategorySlug(event.target.value)} required />
                </label>
                <label>
                  Default team
                  <Select
                    ariaLabel="Default team"
                    value={categoryTeam}
                    onChange={setCategoryTeam}
                    options={config.teams.map((team) => ({ value: team.id, label: team.name }))}
                  />
                </label>
                <label>
                  Default priority
                  <Select
                    ariaLabel="Default priority"
                    value={categoryPriority}
                    onChange={setCategoryPriority}
                    options={config.priorities.map((priority) => ({ value: priority.id, label: priority.label }))}
                  />
                </label>
                <div className="form-actions span-2">
                  <button className="button secondary" disabled={busy}>
                    {editingCategoryId ? "Update category" : "Create category"}
                  </button>
                  {editingCategoryId && (
                    <button type="button" className="button ghost" onClick={() => { setEditingCategoryId(""); setCategoryName(""); setCategorySlug(""); setCategoryPriority(""); }}>
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            </div>
          )}
        </div>
      </section>

      <div className="admin-section-divider">
        <div className="eyebrow">Service levels & routing</div>
        <h3>Priorities, SLAs & Automation</h3>
      </div>

      <section className="card" id="priorities">
        <div className="admin-split" style={!canManage ? { gridTemplateColumns: "1fr" } : undefined}>
          <div className="admin-split-col">
            <div className="admin-split-head">
              <h2>Priorities</h2>
              <span className="badge subtle">{config.priorities.length}</span>
            </div>
            {config.priorities.length === 0 ? (
              <EmptyState title="No priorities" />
            ) : (
              <ul className="config-list">
                {config.priorities.map((priority) => (
                  <li key={priority.id}>
                    <div>
                      <strong>{priority.label}</strong>
                      <span className="muted small">rank {priority.rank}</span>
                    </div>
                    <ConfigActions
                      onEdit={() => editPriority(priority)}
                      onRemove={() => deactivate(`/t/${tenantSlug}/priorities/${priority.id}`, priority.label)}
                      canManage={canManage}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
          {canManage && (
            <div className="admin-split-col admin-split-form">
              <h2>{editingPriorityId ? "Edit priority" : "Add a priority"}</h2>
              <form className="form-grid" onSubmit={submitPriority}>
                <label className="span-2">
                  Label
                  <input
                    value={priorityLabel}
                    onChange={(event) => {
                      setPriorityLabel(event.target.value);
                      setPriorityKey(slugify(event.target.value));
                    }}
                    required
                  />
                </label>
                <div className="inline-fields span-2">
                  <label>
                    Key
                    <input value={priorityKey} onChange={(event) => setPriorityKey(event.target.value)} required />
                  </label>
                  <label>
                    Rank
                    <input
                      type="number"
                      min={1}
                      value={priorityRank}
                      onChange={(event) => setPriorityRank(event.target.value)}
                      required
                    />
                  </label>
                  <label>
                    Color
                    <Select
                      ariaLabel="Color"
                      value={priorityColor}
                      onChange={setPriorityColor}
                      options={[
                        { value: "red", label: "Red" },
                        { value: "orange", label: "Orange" },
                        { value: "blue", label: "Blue" },
                        { value: "green", label: "Green" },
                        { value: "gray", label: "Gray" },
                      ]}
                    />
                  </label>
                </div>
                <div className="form-actions span-2">
                  <button className="button secondary" disabled={busy}>
                    {editingPriorityId ? "Update priority" : "Create priority"}
                  </button>
                  {editingPriorityId && (
                    <button type="button" className="button ghost" onClick={() => { setEditingPriorityId(""); setPriorityLabel(""); setPriorityKey(""); }}>
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            </div>
          )}
        </div>
      </section>

      <section className="card" id="sla-policies">
        <div className="admin-split" style={!canManage ? { gridTemplateColumns: "1fr" } : undefined}>
          <div className="admin-split-col">
            <div className="admin-split-head">
              <h2>SLA policies</h2>
              <span className="badge subtle">{config.sla_policies.length}</span>
            </div>
            {config.sla_policies.length === 0 ? (
              <EmptyState title="No SLA policies">Create one to add response and resolution targets.</EmptyState>
            ) : (
              <ul className="config-list">
                {config.sla_policies.map((policy) => (
                  <li key={policy.id}>
                    <div>
                      <strong>{policy.name}</strong>
                      <span className="muted small">
                        {policy.priority_id ? priorityNameById.get(policy.priority_id) : "Any priority"} ·{" "}
                        {policy.category_id ? categoryNameById.get(policy.category_id) : "Any category"} ·{" "}
                        {policy.response_minutes}m / {policy.resolution_minutes}m ·{" "}
                        {policy.business_hours_only ? "business hours" : "24x7"}
                      </span>
                    </div>
                    <ConfigActions
                      onEdit={() => editSla(policy)}
                      onRemove={() => deactivate(`/t/${tenantSlug}/sla-policies/${policy.id}`, policy.name)}
                      canManage={canManage}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
          {canManage && (
            <div className="admin-split-col admin-split-form">
              <h2>{editingSlaId ? "Edit SLA policy" : "Add an SLA policy"}</h2>
              <form className="form-grid" onSubmit={submitSla}>
                <label className="span-2">
                  Name
                  <input value={slaName} onChange={(event) => setSlaName(event.target.value)} required />
                </label>
                <div className="inline-fields span-2">
                  <label>
                    Priority
                    <Select
                      ariaLabel="SLA priority"
                      value={slaPriority}
                      onChange={setSlaPriority}
                      options={[
                        { value: "", label: "All priorities" },
                        ...config.priorities.map((priority) => ({ value: priority.id, label: priority.label })),
                      ]}
                    />
                  </label>
                  <label>
                    Category
                    <Select
                      ariaLabel="SLA category"
                      value={slaCategory}
                      onChange={setSlaCategory}
                      options={[
                        { value: "", label: "All categories" },
                        ...config.categories.map((category) => ({ value: category.id, label: category.name })),
                      ]}
                    />
                  </label>
                </div>
                <div className="inline-fields span-2">
                  <label>
                    Response minutes
                    <input
                      type="number"
                      min={1}
                      value={slaResponse}
                      onChange={(event) => setSlaResponse(event.target.value)}
                      required
                    />
                  </label>
                  <label>
                    Resolution minutes
                    <input
                      type="number"
                      min={1}
                      value={slaResolution}
                      onChange={(event) => setSlaResolution(event.target.value)}
                      required
                    />
                  </label>
                </div>
                <label className="check-row span-2">
                  <input
                    type="checkbox"
                    checked={slaBusinessHours}
                    onChange={(event) => setSlaBusinessHours(event.target.checked)}
                  />
                  Business hours only (pause clock outside operating hours)
                </label>
                <div className="form-actions span-2">
                  <button className="button secondary" disabled={busy}>
                    {editingSlaId ? "Update SLA policy" : "Create SLA policy"}
                  </button>
                  {editingSlaId && (
                    <button type="button" className="button ghost" onClick={() => { setEditingSlaId(""); setSlaName(""); }}>
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            </div>
          )}
        </div>
      </section>

      <section className="card" id="escalations">
        <div className="admin-split" style={!canManage ? { gridTemplateColumns: "1fr" } : undefined}>
          <div className="admin-split-col">
            <div className="admin-split-head">
              <h2>Escalation policies</h2>
              <span className="badge subtle">{config.escalation_policies?.length ?? 0}</span>
            </div>
            {(config.escalation_policies?.length ?? 0) === 0 ? (
              <EmptyState title="No escalation policies">
                Add one to notify a manager, team lead, or team before an SLA is breached.
              </EmptyState>
            ) : (
              <ul className="config-list">
                {config.escalation_policies?.map((policy) => (
                  <li key={policy.id}>
                    <div>
                      <strong>{policy.name}</strong>
                      <span className="muted small">
                        {humanize(policy.sla_kind)} · {policy.threshold_percent}% ·{" "}
                        {policy.target_type === "team"
                          ? `Team: ${teamNameById.get(policy.target_team_id ?? "") ?? "Unknown"}`
                          : humanize(policy.target_type)}
                      </span>
                    </div>
                    <ConfigActions
                      onEdit={() => editEscalation(policy)}
                      onRemove={() => deactivate(`/t/${tenantSlug}/escalation-policies/${policy.id}`, policy.name)}
                      canManage={canManage}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
          {canManage && (
            <div className="admin-split-col admin-split-form">
              <h2>{editingEscalationId ? "Edit escalation policy" : "Add an escalation policy"}</h2>
              <form className="form-grid" onSubmit={submitEscalation}>
                <label className="span-2">
                  Name
                  <input
                    value={escalationName}
                    onChange={(event) => setEscalationName(event.target.value)}
                    required
                  />
                </label>
                <div className="inline-fields span-2">
                  <label>
                    SLA clock
                    <Select
                      ariaLabel="Escalation SLA clock"
                      value={escalationKind}
                      onChange={(next) => setEscalationKind(next as "response" | "resolution")}
                      options={[
                        { value: "response", label: "Response" },
                        { value: "resolution", label: "Resolution" },
                      ]}
                    />
                  </label>
                  <label>
                    Threshold %
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={escalationThreshold}
                      onChange={(event) => setEscalationThreshold(event.target.value)}
                      required
                    />
                  </label>
                </div>
                <label className="span-2">
                  Notify
                  <Select
                    ariaLabel="Escalation target"
                    value={escalationTargetType}
                    onChange={(next) =>
                      setEscalationTargetType(next as "manager" | "team_lead" | "team")
                    }
                    options={[
                      { value: "manager", label: "Ticket assignee's manager" },
                      { value: "team_lead", label: "Ticket team's lead" },
                      { value: "team", label: "Specific team" },
                    ]}
                  />
                </label>
                {escalationTargetType === "team" && (
                  <label className="span-2">
                    Team
                    <Select
                      ariaLabel="Escalation team"
                      value={escalationTeam}
                      onChange={setEscalationTeam}
                      options={[
                        { value: "", label: "Choose a team" },
                        ...config.teams.map((team) => ({ value: team.id, label: team.name })),
                      ]}
                    />
                  </label>
                )}
                <div className="form-actions span-2">
                  <button className="button secondary" disabled={busy}>
                    {editingEscalationId ? "Update escalation policy" : "Create escalation policy"}
                  </button>
                  {editingEscalationId && (
                    <button
                      type="button"
                      className="button ghost"
                      onClick={() => {
                        setEditingEscalationId("");
                        setEscalationName("");
                        setEscalationThreshold("80");
                        setEscalationTeam("");
                      }}
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            </div>
          )}
        </div>
      </section>

      <section className="card" id="holidays">
        <div className="admin-split" style={!canManage ? { gridTemplateColumns: "1fr" } : undefined}>
          <div className="admin-split-col">
            <div className="admin-split-head">
              <h2>Holidays</h2>
              <span className="badge subtle">{config.holidays?.length ?? 0}</span>
            </div>
            {(config.holidays?.length ?? 0) === 0 ? (
              <EmptyState title="No holidays">
                Business-hours SLA clocks will pause on listed holidays.
              </EmptyState>
            ) : (
              <ul className="config-list">
                {config.holidays?.map((holiday) => (
                  <li key={holiday.holiday_on}>
                    <div>
                      <strong>{holiday.name}</strong>
                      <span className="muted small">{holiday.holiday_on}</span>
                    </div>
                    {canManage && (
                      <button
                        type="button"
                        className="button ghost small"
                        onClick={() => removeHoliday(holiday.holiday_on, holiday.name)}
                      >
                        Remove
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
          {canManage && (
            <div className="admin-split-col admin-split-form">
              <h2>Add a holiday</h2>
              <form className="form-grid" onSubmit={submitHoliday}>
                <label>
                  Date
                  <input
                    type="date"
                    value={holidayDate}
                    onChange={(event) => setHolidayDate(event.target.value)}
                    required
                  />
                </label>
                <label>
                  Name
                  <input
                    value={holidayName}
                    onChange={(event) => setHolidayName(event.target.value)}
                    placeholder="Public holiday"
                    required
                  />
                </label>
                <div className="form-actions span-2">
                  <button className="button secondary" disabled={busy}>
                    Add holiday
                  </button>
                </div>
              </form>
            </div>
          )}
        </div>
      </section>

      <section className="card" id="routing-rules">
        <div className="admin-split" style={!canManage ? { gridTemplateColumns: "1fr" } : undefined}>
          <div className="admin-split-col">
            <div className="admin-split-head">
              <h2>Routing rules</h2>
              <span className="badge subtle">{config.routing_rules.length}</span>
            </div>
            {config.routing_rules.length === 0 ? (
              <EmptyState title="No routing rules">Tickets fall back to the category default team.</EmptyState>
            ) : (
              <ul className="config-list">
                {config.routing_rules.map((rule) => (
                  <li key={rule.id}>
                    <div>
                      <strong>{rule.name}</strong>
                      <span className="muted small">→ {teamNameById.get(rule.team_id) ?? "Unknown team"}</span>
                    </div>
                    <ConfigActions
                      onEdit={() => editRule(rule)}
                      onRemove={() => deactivate(`/t/${tenantSlug}/routing-rules/${rule.id}`, rule.name)}
                      canManage={canManage}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
          {canManage && (
            <div className="admin-split-col admin-split-form">
              <h2>{editingRuleId ? "Edit routing rule" : "Add a routing rule"}</h2>
              <p className="muted">
                Rules run before the category default, and the newest rule wins when two rules are equally specific. This
                builder creates a single category condition; the API accepts combined priority and custom-field conditions
                too.
              </p>
              <form className="form-grid" onSubmit={submitRule}>
                <label className="span-2">
                  Rule name
                  <input value={ruleName} onChange={(event) => setRuleName(event.target.value)} required />
                </label>
                <label>
                  When category is
                  <Select
                    ariaLabel="When category is"
                    value={ruleCategory}
                    onChange={setRuleCategory}
                    options={config.categories.map((category) => ({ value: category.id, label: category.name }))}
                  />
                </label>
                <label>
                  Route to
                  <Select
                    ariaLabel="Route to"
                    value={ruleTeam}
                    onChange={setRuleTeam}
                    options={config.teams.map((team) => ({ value: team.id, label: team.name }))}
                  />
                </label>
                <div className="form-actions span-2">
                  <button className="button secondary" disabled={busy}>
                    {editingRuleId ? "Update rule" : "Create rule"}
                  </button>
                  {editingRuleId && (
                    <button type="button" className="button ghost" onClick={() => { setEditingRuleId(""); setRuleName(""); }}>
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            </div>
          )}
        </div>
      </section>

      <div className="admin-section-divider">
        <div className="eyebrow">Ticket fields & snippets</div>
        <h3>Custom Fields & Canned Responses</h3>
      </div>

      <section className="card" id="custom-fields">
        <div className="admin-split" style={!canManage ? { gridTemplateColumns: "1fr" } : undefined}>
          <div className="admin-split-col">
            <div className="admin-split-head">
              <h2>Custom fields</h2>
              <span className="badge subtle">{config.custom_fields.length}</span>
            </div>
            {config.custom_fields.length === 0 ? (
              <EmptyState title="No custom fields" />
            ) : (
              <ul className="config-list">
                {config.custom_fields.map((field) => (
                  <li key={field.id}>
                    <div>
                      <strong>{field.label}</strong>
                      <span className="muted small">
                        {field.type} · {field.visibility}
                        {field.required ? " · required" : ""}
                      </span>
                    </div>
                    <ConfigActions
                      onEdit={() => editField(field)}
                      onRemove={() => deactivate(`/t/${tenantSlug}/custom-fields/${field.id}`, field.label)}
                      canManage={canManage}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
          {canManage && (
            <div className="admin-split-col admin-split-form">
              <h2>{editingFieldId ? "Edit custom field" : "Add a custom field"}</h2>
              <form className="form-grid" onSubmit={submitField}>
                <label>
                  Label
                  <input
                    value={fieldLabel}
                    onChange={(event) => {
                      setFieldLabel(event.target.value);
                      setFieldKeyValue(fieldKey(event.target.value));
                    }}
                    required
                  />
                </label>
                <label>
                  Key
                  <input value={fieldKeyValue} onChange={(event) => setFieldKeyValue(event.target.value)} required />
                </label>
                <div className="inline-fields span-2">
                  <label>
                    Type
                    <Select
                      ariaLabel="Custom field type"
                      value={fieldType}
                      onChange={setFieldType}
                      options={["text", "textarea", "number", "date", "select", "multiselect", "checkbox"].map((type) => ({
                        value: type,
                        label: humanize(type),
                      }))}
                    />
                  </label>
                  <label>
                    Visibility
                    <Select
                      ariaLabel="Custom field visibility"
                      value={fieldVisibility}
                      onChange={setFieldVisibility}
                      options={[
                        { value: "internal", label: "Internal" },
                        { value: "public", label: "Public" },
                      ]}
                    />
                  </label>
                </div>
                {(fieldType === "select" || fieldType === "multiselect") && (
                  <label className="span-2">
                    Options (comma separated)
                    <input value={fieldOptions} onChange={(event) => setFieldOptions(event.target.value)} required />
                  </label>
                )}
                <label className="span-2">
                  Applies to category
                  <Select
                    ariaLabel="Applies to category"
                    value={fieldCategory}
                    onChange={setFieldCategory}
                    options={[
                      { value: "", label: "All categories" },
                      ...config.categories.map((category) => ({ value: category.id, label: category.name })),
                    ]}
                  />
                </label>
                <label className="check-row span-2">
                  <input type="checkbox" checked={fieldRequired} onChange={(event) => setFieldRequired(event.target.checked)} />
                  Required
                </label>
                <div className="form-actions span-2">
                  <button className="button secondary" disabled={busy}>
                    {editingFieldId ? "Update field" : "Create field"}
                  </button>
                  {editingFieldId && (
                    <button type="button" className="button ghost" onClick={() => { setEditingFieldId(""); setFieldLabel(""); setFieldKeyValue(""); setFieldOptions(""); }}>
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            </div>
          )}
        </div>
      </section>

      <section className="card" id="canned-responses">
        <div className="admin-split" style={!canManage ? { gridTemplateColumns: "1fr" } : undefined}>
          <div className="admin-split-col">
            <div className="admin-split-head">
              <h2>Canned responses</h2>
              <span className="badge subtle">{config.canned_responses?.length ?? 0}</span>
            </div>
            {(config.canned_responses?.length ?? 0) === 0 ? (
              <EmptyState title="No canned responses">Save common replies as snippets for agents.</EmptyState>
            ) : (
              <ul className="config-list">
                {config.canned_responses?.map((canned) => (
                  <li key={canned.id}>
                    <div>
                      <strong>{canned.title}</strong>
                      <span className="muted small">/{canned.shortcut} · {canned.body.slice(0, 50)}{canned.body.length > 50 ? "..." : ""}</span>
                    </div>
                    <ConfigActions
                      onEdit={() => editCanned(canned)}
                      onRemove={() => deactivate(`/t/${tenantSlug}/canned-responses/${canned.id}`, canned.title)}
                      canManage={canManage}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
          {canManage && (
            <div className="admin-split-col admin-split-form">
              <h2>{editingCannedId ? "Edit canned response" : "Add a canned response"}</h2>
              <p className="muted">
                Snippets for fast agent replies. Placeholders like <code>{"{{requester.name}}"}</code>, <code>{"{{ticket.number}}"}</code>, <code>{"{{agent.name}}"}</code> are interpolated when inserted.
              </p>
              <form className="form-grid" onSubmit={submitCanned}>
                <label>
                  Title
                  <input
                    value={cannedTitle}
                    onChange={(event) => setCannedTitle(event.target.value)}
                    placeholder="e.g. Acknowledge and investigate"
                    maxLength={120}
                    required
                  />
                </label>
                <label>
                  Shortcut
                  <input
                    value={cannedShortcut}
                    onChange={(event) => setCannedShortcut(event.target.value)}
                    placeholder="e.g. ack"
                    maxLength={50}
                    required
                  />
                </label>
                <label className="span-2">
                  Response body
                  <textarea
                    value={cannedBody}
                    onChange={(event) => setCannedBody(event.target.value)}
                    rows={4}
                    placeholder="Write the canned response message..."
                    maxLength={20000}
                    required
                  />
                </label>
                <div className="form-actions span-2">
                  <button className="button secondary" disabled={busy}>
                    {editingCannedId ? "Update canned response" : "Create canned response"}
                  </button>
                  {editingCannedId && (
                    <button
                      type="button"
                      className="button ghost"
                      onClick={() => {
                        setEditingCannedId("");
                        setCannedTitle("");
                        setCannedShortcut("");
                        setCannedBody("");
                      }}
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            </div>
          )}
        </div>
      </section>

      <div className="admin-section-divider">
        <div className="eyebrow">Communications</div>
        <h3>Email Delivery & Channels</h3>
      </div>

      <div className="two-col-grid" style={{ marginBottom: "20px" }}>
        <section className="card" id="smtp">
          <div className="section-heading">
            <div>
              <h2>Outbound SMTP Service</h2>
              <p className="muted">Transactional mail delivery via Resend / SMTP worker.</p>
            </div>
            <span
              className={`badge ${config.email?.outbound_configured ? "status-open" : "status-pending"}`}
              style={{ alignSelf: "flex-start" }}
            >
              {config.email?.outbound_configured ? "Configured" : "Not configured"}
            </span>
          </div>
          <div className="stack" style={{ gap: "12px", marginTop: "12px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: "12px", borderBottom: "1px solid var(--hairline)", paddingBottom: "8px" }}>
              <span className="muted">SMTP Provider</span>
              <strong>
                {config.email?.smtp_host
                  ? `${config.email.smtp_host} (Port ${config.email.smtp_port}${config.email.smtp_secure ? " SSL" : " STARTTLS"})`
                  : "Not configured"}
              </strong>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", gap: "12px", borderBottom: "1px solid var(--hairline)", paddingBottom: "8px" }}>
              <span className="muted">Sender Address</span>
              <strong>{config.email?.from_address ?? "Not configured"}</strong>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", gap: "12px", borderBottom: "1px solid var(--hairline)", paddingBottom: "8px" }}>
              <span className="muted">Delivery Queue</span>
              <span>Worker active - Automatic retry</span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", gap: "12px" }}>
              <span className="muted">Security</span>
              <span>
                {config.email?.smtp_secure ? "TLS on connect" : "STARTTLS when available"} - Credentials from environment
              </span>
            </div>
          </div>
        </section>

        <section className="card" id="inbound-email">
          <div className="section-heading">
            <div>
              <h2>Inbound Email Intake</h2>
              <p className="muted">Convert incoming emails directly into tracked support tickets.</p>
            </div>
            <span
              className={`badge ${config.email?.inbound_domain ? "status-open" : "status-pending"}`}
              style={{ alignSelf: "flex-start" }}
            >
              {config.email?.inbound_domain ? "Configured" : "Domain not set"}
            </span>
          </div>
          <div className="stack" style={{ gap: "12px", marginTop: "12px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: "12px", borderBottom: "1px solid var(--hairline)", paddingBottom: "8px" }}>
              <span className="muted">Support Address</span>
              <strong>
                {config.email?.inbound_domain
                  ? `support@${tenantSlug}.${config.email.inbound_domain}`
                  : "Set INBOUND_EMAIL_DOMAIN"}
              </strong>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", gap: "12px", borderBottom: "1px solid var(--hairline)", paddingBottom: "8px" }}>
              <span className="muted">Webhook Endpoint</span>
              <code>/api/t/{tenantSlug}/inbound/email</code>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", gap: "12px", borderBottom: "1px solid var(--hairline)", paddingBottom: "8px" }}>
              <span className="muted">Thread Matching</span>
              <span>RFC 5322 In-Reply-To & Subject headers</span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", gap: "12px" }}>
              <span className="muted">User Provisioning</span>
              <span>Automatic requester onboarding</span>
            </div>
          </div>
        </section>
      </div>

      <div className="callout" style={{ marginBottom: "20px", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px" }}>
        <div>
          <strong>Looking for live email delivery telemetry?</strong>
          <p className="muted small" style={{ margin: "2px 0 0 0" }}>
            Real-time delivery events, SMTP status codes (250 OK), and inbound intake logs are monitored under Insights.
          </p>
        </div>
        <Link to={`/t/${tenantSlug}/email-logs`} className="button secondary small">
          View email delivery logs
        </Link>
      </div>

      <section className="card" id="notifications">
        <h2>Notification templates</h2>
        <p className="muted">
          Placeholders use <code>{"{{name}}"}</code> syntax. Notifications are queued for the worker and sent when SMTP is
          configured.
        </p>
        <div className="stack">
          {templates.map((template) => (
            <TemplateEditor
              key={template.id}
              tenantSlug={tenantSlug}
              template={template}
              canManage={canManage}
              onSaved={() => setRefresh((value) => value + 1)}
            />
          ))}
        </div>
      </section>

      <div className="admin-section-divider">
        <div className="eyebrow">Assistant</div>
        <h3>AI Ticket Assist</h3>
      </div>

      <AiSettingsSection tenantSlug={tenantSlug} canManage={canManage} />
    </div>
  );
}

function ConfigActions({
  onEdit,
  onRemove,
  canManage = true,
}: {
  onEdit: () => void;
  onRemove: () => void;
  canManage?: boolean;
}) {
  if (!canManage) return null;
  return (
    <div className="config-actions">
      <button type="button" className="button ghost small" onClick={onEdit}>
        Edit
      </button>
      <button type="button" className="button ghost small" onClick={onRemove}>
        Deactivate
      </button>
    </div>
  );
}

function TemplateEditor({
  tenantSlug,
  template,
  onSaved,
  canManage = true,
}: {
  tenantSlug: string;
  template: NotificationTemplate;
  onSaved: () => void;
  canManage?: boolean;
}) {
  const [subject, setSubject] = useState(template.subject);
  const [body, setBody] = useState(template.body);
  const [active, setActive] = useState(template.is_active);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!canManage) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await put(`/t/${tenantSlug}/notification-templates/${template.id}`, {
        subject,
        body,
        isActive: active,
      });
      setSaved(true);
      onSaved();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="template-editor" onSubmit={(event) => void save(event)}>
      <fieldset disabled={!canManage} style={{ border: "none", padding: 0, margin: 0, display: "contents" }}>
        <div className="template-editor-head">
          <strong>{humanize(template.key)}</strong>
          <label className="check-row">
            <input type="checkbox" checked={active} onChange={(event) => setActive(event.target.checked)} />
            Active
          </label>
        </div>
        <label>
          Subject
          <input value={subject} onChange={(event) => setSubject(event.target.value)} required maxLength={300} />
        </label>
        <label>
          Body
          <textarea value={body} onChange={(event) => setBody(event.target.value)} required rows={5} />
        </label>
      </fieldset>
      <div className="inline-fields">
        {canManage ? (
          <button className="button secondary" disabled={busy}>
            {busy ? "Saving…" : "Save template"}
          </button>
        ) : (
          <span className="badge subtle">Read-only template</span>
        )}
        {saved && <span className="muted small" role="status">Saved</span>}
        {error && <span className="danger small" role="alert">{error}</span>}
      </div>
    </form>
  );
}
