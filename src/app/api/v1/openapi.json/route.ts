export const dynamic = "force-static";

const person = { type: "object", properties: { email: { type: "string", format: "email" }, department: { type: "string", nullable: true } }, required: ["email"] };
const err = { description: "Error", content: { "application/json": { schema: { type: "object", properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } } } } } } } };

/** Machine-readable description of the public API (OpenAPI 3.0). Human docs: docs/API.md. */
export function GET() {
  const spec = {
    openapi: "3.0.3",
    info: { title: "LeaveBy API", version: "1.0.0", description: "Account-level HR data and privacy-protected aggregates. No individual commute, address, route or routine data is ever available." },
    servers: [{ url: "/api/v1" }],
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "Organisation API key (lbk_...). Create one under Company > Integrations." } } },
    security: [{ bearer: [] }],
    paths: {
      "/roster": { get: { summary: "List employees (scope roster:read)", parameters: [{ name: "page", in: "query", schema: { type: "integer" } }, { name: "pageSize", in: "query", schema: { type: "integer", maximum: 500 } }], responses: { "200": { description: "A page of people" }, "401": err, "403": err, "429": err } } },
      "/roster/diff": { post: { summary: "Compare an HR list with LeaveBy; changes nothing (scope roster:read)", requestBody: { content: { "application/json": { schema: { type: "object", properties: { people: { type: "array", items: person } } } } } }, responses: { "200": { description: "toInvite / alreadyMembers / alreadyInvited / inLeaveByNotInHr" }, "400": err } } },
      "/roster/invitations": { post: { summary: "Send invitations, max 200 per call (scope roster:write)", requestBody: { content: { "application/json": { schema: { type: "object", properties: { people: { type: "array", items: person, maxItems: 200 } } } } } }, responses: { "200": { description: "Per-person outcome: sent / send_failed / skipped" }, "400": err } } },
      "/reports/commute": { get: { summary: "Aggregate commute report; groups smaller than the minimum are null (scope reports:read)", parameters: [{ name: "weeks", in: "query", schema: { type: "integer", minimum: 1, maximum: 26 } }], responses: { "200": { description: "Report" } } } },
    },
  };
  return new Response(JSON.stringify(spec), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
}
