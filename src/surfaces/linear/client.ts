/**
 * Minimal Linear API client: an app token from the OAuth client-credentials
 * grant, and agent activities. Uses fetch so there are no new dependencies.
 */
import { randomUUID } from "node:crypto";
import { retryWithDelays } from "../../utils/retry.js";

const API_URL = "https://api.linear.app/graphql";
const TOKEN_URL = "https://api.linear.app/oauth/token";
/** `app:mentionable` lets people @mention the agent; `app:assignable` lets them delegate issues to it. */
const SCOPES = "read,write,app:mentionable,app:assignable";
const REQUEST_TIMEOUT_MS = 20_000;
/** Client-credentials tokens last 30 days; renew well before that. */
const REFRESH_MARGIN_MS = 60 * 60 * 1000;
export const ACTIVITY_RETRY_DELAYS_MS = [2_000, 10_000, 30_000];

export type ActivityContent =
  | { type: "thought"; body: string }
  | { type: "response"; body: string }
  | { type: "error"; body: string };

export interface ActivityOpts {
  /** Only thoughts may be ephemeral: the next activity replaces them. */
  ephemeral?: boolean;
  /** Reused on retries so a lost response can't post twice. */
  id?: string;
}

export interface LinearApi {
  createActivity(agentSessionId: string, content: ActivityContent, opts?: ActivityOpts): Promise<void>;
  /** Verify the session owner and the specific receipt. Never fetch issue or message bodies. */
  hasActivity?(agentSessionId: string, appUserId: string, activityId: string): Promise<boolean>;
}

export interface LinearIdentity {
  appUserId: string;
  organizationId: string;
  organizationName: string;
}

export class LinearClient implements LinearApi {
  private token: { value: string; expiresAt: number } | null = null;
  private pendingToken: Promise<string> | null = null;

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
  ) {}

  private async accessToken(forceRefresh: boolean): Promise<string> {
    if (!forceRefresh && this.token && this.token.expiresAt - Date.now() > REFRESH_MARGIN_MS) {
      return this.token.value;
    }
    this.pendingToken ??= this.requestToken().finally(() => {
      this.pendingToken = null;
    });
    return this.pendingToken;
  }

  private async requestToken(): Promise<string> {
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        scope: SCOPES,
        client_id: this.clientId,
        client_secret: this.clientSecret,
      }),
    });
    if (!res.ok) throw new Error(`Linear token request failed: HTTP ${res.status}`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
    return body.access_token;
  }

  private async graphql<T>(query: string, variables: Record<string, unknown> = {}, retried = false): Promise<T> {
    const res = await fetch(API_URL, {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${await this.accessToken(retried)}` },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 401 && !retried) return this.graphql<T>(query, variables, true);
    const body = (await res.json().catch(() => ({}))) as { data?: T; errors?: Array<{ message?: string }> };
    if (!res.ok || body.errors?.length || !body.data) {
      // GraphQL messages can echo user-supplied activity contents.
      throw new Error(`Linear GraphQL error: HTTP ${res.status}`);
    }
    return body.data;
  }

  async identity(): Promise<LinearIdentity> {
    const { viewer } = await this.graphql<{ viewer: { id: string; organization: { id: string; name: string } } }>(
      "query { viewer { id organization { id name } } }",
    );
    return { appUserId: viewer.id, organizationId: viewer.organization.id, organizationName: viewer.organization.name };
  }

  async createActivity(agentSessionId: string, content: ActivityContent, opts: ActivityOpts = {}): Promise<void> {
    const { agentActivityCreate } = await this.graphql<{
      agentActivityCreate: { success: boolean; agentActivity?: { id: string } };
    }>(
      "mutation($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success agentActivity { id } } }",
      { input: { agentSessionId, content, ...opts } },
    );
    if (agentActivityCreate?.success !== true || !agentActivityCreate.agentActivity?.id ||
        (opts.id && agentActivityCreate.agentActivity.id !== opts.id)) {
      throw new Error("Linear did not confirm the requested activity");
    }
  }

  async hasActivity(agentSessionId: string, appUserId: string, activityId: string): Promise<boolean> {
    const { agentSession } = await this.graphql<{
      agentSession: { id: string; appUser: { id: string }; activities: { nodes: { id: string }[] } };
    }>(`query ActivityReceipt($session: String!, $filter: AgentActivityFilter!) {
      agentSession(id: $session) {
        id appUser { id }
        activities(first: 1, filter: $filter, includeArchived: true) { nodes { id } }
      }
    }`, { session: agentSessionId, filter: { id: { eq: activityId } } });
    const nodes = agentSession?.activities?.nodes;
    if (agentSession?.id !== agentSessionId || agentSession.appUser?.id !== appUserId ||
        !Array.isArray(nodes) || nodes.length > 1 || (nodes.length && nodes[0]?.id !== activityId)) {
      throw new Error("Invalid Linear activity receipt");
    }
    return nodes.length === 1;
  }
}

/** Posts one agent session's activities in order, retrying non-ephemeral ones. */
export class ActivityQueue {
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly linear: LinearApi,
    private readonly agentSessionId: string,
    private readonly retryDelaysMs: number[] = ACTIVITY_RETRY_DELAYS_MS,
  ) {}

  push(content: ActivityContent, opts: { ephemeral?: boolean } = {}): Promise<void> {
    const sendOpts = { ...opts, id: randomUUID() };
    return this.enqueue(() => this.send(content, sendOpts));
  }

  /** Keep recovered answers ordered with live progress and responses. */
  enqueue(send: () => Promise<void>): Promise<void> {
    const next = this.tail.then(send);
    this.tail = next.catch(() => {});
    return next;
  }

  flush(): Promise<void> {
    return this.tail;
  }

  private async send(content: ActivityContent, opts: ActivityOpts): Promise<void> {
    const delays = opts.ephemeral ? [] : this.retryDelaysMs;
    try {
      await retryWithDelays(() => this.linear.createActivity(this.agentSessionId, content, opts), delays);
    } catch (err) {
      console.error(`[linear] ${this.agentSessionId}: gave up posting ${content.type}:`, err instanceof Error ? err.message : err);
    }
  }
}
