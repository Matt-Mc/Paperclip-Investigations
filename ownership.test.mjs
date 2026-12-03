import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "./dist/worker.js";

const plugin = worker.definition;

test("each approved lead can act on its own task, including legacy single-lead configuration", async () => {
  const auspex = "00000000-0000-4000-8000-000000000001";
  const gom = "00000000-0000-4000-8000-000000000002";
  const socrates = "00000000-0000-4000-8000-000000000003";
  const issueId = "00000000-0000-4000-8000-000000000004";
  const task = { id: issueId, assigneeAgentId: gom, status: "in_progress", checkoutRunId: "gom-run" };
  let config = { leadAgentId: gom };
  await plugin.setup({
    data: { register() {} },
    tools: { register() {} },
    config: { get: async () => config },
    agents: { get: async (id) => ({ name: id === gom ? "GOM" : "Auspex" }) },
    issues: { get: async () => task, getSubtree: async () => ({ issues: [] }) },
  });

  const request = (actor, routeKey = "read", body) => plugin.onApiRequest({
    companyId: "company", params: { issueId }, actor, routeKey, body,
  });
  const fromGom = { agentId: gom, runId: "gom-run" };
  assert.equal((await request(fromGom)).body.owner, "GOM");

  config = { leadAgentId: gom, leadAgentIds: [auspex, gom] };
  assert.equal((await request(fromGom)).body.owner, "GOM");
  assert.equal((await request({ ...fromGom, runId: "stale-run" })).status, 403);
  const evidence = { role: "jira", requestKey: "authorization", question: "Was it authorized?", required: true };
  assert.equal((await request({ agentId: auspex, runId: "auspex-run" }, "delegate", evidence)).status, 403);

  config.pilotIssueId = "00000000-0000-4000-8000-000000000005";
  assert.equal((await request(fromGom)).status, 404);
  assert.equal((await request(fromGom, "delegate", evidence)).status, 404);
  config.pilotIssueId = issueId;
  assert.equal((await request(fromGom)).body.owner, "GOM");

  task.status = "in_review";
  task.assigneeAgentId = socrates;
  task.executionState = { returnAssignee: { agentId: gom } };
  assert.equal((await request({})).body.owner, "GOM");
  assert.equal((await request(fromGom, "delegate", evidence)).status, 409);

  config.leadAgentIds = [auspex];
  assert.equal((await request({})).status, 404);
});

test("the evidence role is offered only when its collector is configured, and creates an Evidence task for it", async () => {
  const lead = "00000000-0000-4000-8000-000000000001";
  const collector = "00000000-0000-4000-8000-000000000006";
  const issueId = "00000000-0000-4000-8000-000000000004";
  const task = { id: issueId, assigneeAgentId: lead, status: "in_progress", checkoutRunId: "lead-run" };
  let config = { leadAgentIds: [lead], jiraAgentId: collector };
  const created = [];
  await plugin.setup({
    data: { register() {} },
    tools: { register() {} },
    config: { get: async () => config },
    agents: { get: async (id) => ({ id, name: id === lead ? "Auspex" : "Evidence Collector", status: "idle" }) },
    issues: {
      get: async () => task,
      getSubtree: async () => ({ issues: [] }),
      list: async () => [],
      assertCheckoutOwner: async () => {},
      create: async (input) => { created.push(input); return { id: "child", identifier: "POL-1", status: "todo", ...input }; },
      relations: { addBlockers: async () => {} },
      requestWakeup: async () => ({ queued: true }),
    },
  });
  const request = (routeKey, body) => plugin.onApiRequest({
    companyId: "company", params: { issueId }, actor: { agentId: lead, runId: "lead-run" }, routeKey, body,
  });
  const ask = { role: "evidence", requestKey: "login-history", question: "Okta logins for the actor, 24h before the event.", required: true };

  assert.deepEqual((await request("read")).body.specialists.map(({ role }) => role), ["jira"]);
  assert.equal((await request("delegate", ask)).status, 409);
  assert.equal(created.length, 0);

  config = { ...config, evidenceAgentId: collector };
  assert.deepEqual((await request("read")).body.specialists.map(({ role }) => role).sort(), ["evidence", "jira"]);
  const sent = await request("delegate", ask);
  assert.equal(sent.body.identifier, "POL-1");
  assert.equal(created[0].title, "Evidence · login-history");
  assert.equal(created[0].assigneeAgentId, collector);
  assert.match(created[0].description, /read-only sources/);
  assert.equal(created[0].originId, `${issueId}:evidence:login-history`);
});
