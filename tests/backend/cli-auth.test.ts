import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { run } from "../../scripts/app-cli";
import type { CliAuthDependencies } from "../../scripts/cli-auth";
import { osCredentialStore } from "../../scripts/cli-credential-store";

const keyring = vi.hoisted(() => ({
  entry: vi.fn(),
  getPassword: vi.fn(),
  setPassword: vi.fn(),
  deletePassword: vi.fn(),
}));

vi.mock("@napi-rs/keyring", () => ({
  AsyncEntry: class {
    constructor(...args: unknown[]) { keyring.entry(...args); }
    getPassword = keyring.getPassword;
    setPassword = keyring.setPassword;
    deletePassword = keyring.deletePassword;
  },
}));

const config = { APP_API_URL: "https://app.example", SUPABASE_AUTH_URL: "https://identity.example", SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test-key-with-enough-entropy" };

function credentialFixture() {
  const entries = new Map<string, string>();
  const store = {
    get: vi.fn(async (profile: string) => entries.get(profile) ?? null),
    set: vi.fn(async (profile: string, value: string) => { entries.set(profile, value); }),
    remove: vi.fn(async (profile: string) => { entries.delete(profile); }),
  };
  return { entries, store };
}

function legacyPath(root: string) {
  const profile = createHash("sha256").update(`${config.APP_API_URL}\n${config.SUPABASE_AUTH_URL}`).digest("hex");
  const directory = join(root, "ai-app-jumpstart", "auth");
  return { directory, file: join(directory, `${profile}.json`) };
}

afterEach(() => vi.unstubAllEnvs());

it("uses the platform credential API and keeps native diagnostics private", async () => {
  keyring.getPassword.mockResolvedValueOnce("stored");
  await osCredentialStore.set("deployment", "stored");
  await expect(osCredentialStore.get("deployment")).resolves.toBe("stored");
  await osCredentialStore.remove("deployment");
  expect(keyring.entry).toHaveBeenCalledWith("ai-app-jumpstart.cli-auth", "deployment", { linux: { store: "secret-service" } });
  expect(keyring.setPassword).toHaveBeenCalledWith("stored");
  expect(keyring.deletePassword).toHaveBeenCalledOnce();
  keyring.getPassword.mockRejectedValueOnce(new Error("private-native-diagnostic"));
  await expect(osCredentialStore.get("deployment")).rejects.toThrow(/^The operating system credential store is unavailable\./);
});

it("signs in interactively, refreshes the saved session, and revokes only that local Supabase session on logout", async () => {
  let now = 1_800_000_000_000;
  const sessions: Array<{ access_token: string; refresh_token: string; expires_in: number; expires_at: number }> = [];
  const methods = {
    signInWithPassword: vi.fn(async ({ email, password }: { email: string; password: string }) => {
      expect(email).toBe("person@example.test");
      expect(password).toBe("private-password");
      const session = { access_token: "short-lived-access-secret", refresh_token: "long-lived-refresh-secret", expires_in: 30, expires_at: Math.floor(now / 1000) + 30 };
      sessions.push(session);
      return { data: { session }, error: null };
    }),
    refreshSession: vi.fn(async ({ refresh_token }: { refresh_token: string }) => {
      expect(refresh_token).toBe("long-lived-refresh-secret");
      const session = { access_token: "refreshed-access-secret", refresh_token: "rotated-refresh-secret", expires_in: 3600, expires_at: Math.floor(now / 1000) + 3600 };
      sessions.push(session);
      return { data: { session }, error: null };
    }),
    setSession: vi.fn(async ({ access_token, refresh_token }: { access_token: string; refresh_token: string }) => {
      expect(access_token).toBe("refreshed-access-secret");
      expect(refresh_token).toBe("rotated-refresh-secret");
      return { data: { session: sessions.at(-1)! }, error: null };
    }),
    signOut: vi.fn(async ({ scope }: { scope?: "local" | "global" | "others" } = {}) => {
      expect(scope).toBe("local");
      return { error: null };
    }),
  };
  const dependencies: CliAuthDependencies = {
    configRoot: await mkdtemp(join(tmpdir(), "jumpstart-cli-auth-")),
    now: () => now,
    createClient: () => ({ auth: methods }) as never,
    promptCredentials: async () => ({ email: "person@example.test", password: "private-password" }),
  };
  const credential = credentialFixture();
  dependencies.credentialStore = credential.store;
  try {
    expect(await run(["auth", "login"], config, fetch, dependencies)).toMatchObject({ status: "authenticated", source: "saved-session" });
    expect(methods.signInWithPassword).toHaveBeenCalledOnce();
    await expect(run(["auth", "login"], config, fetch, dependencies)).rejects.toThrow("Run auth logout before switching accounts");
    expect(methods.signInWithPassword).toHaveBeenCalledOnce();
    const [saved] = [...credential.entries.values()];
    expect(saved).not.toContain("person@example.test");
    expect(saved).not.toContain("private-password");
    expect(saved).toContain("long-lived-refresh-secret");
    expect(await readdir(dependencies.configRoot!)).toEqual([]);

    const request = vi.fn<typeof fetch>(async (_url, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer refreshed-access-secret");
      return Response.json({ items: [], nextCursor: null });
    });
    expect(await run(["list"], config, request, dependencies)).toMatchObject({ items: [], nextCursor: null });
    expect(methods.refreshSession).toHaveBeenCalledOnce();
    const status = await run(["auth", "status"], config, fetch, dependencies);
    expect(status).toMatchObject({ status: "authenticated", source: "saved-session" });

    now += 3_600_000;
    expect(await run(["auth", "logout"], config, fetch, dependencies)).toMatchObject({ status: "signed-out", savedSessionRemoved: true, remoteRevoked: true });
    expect(methods.setSession).toHaveBeenCalledOnce();
    expect(methods.signOut).toHaveBeenCalledOnce();
    expect(await run(["auth", "status"], config, fetch, dependencies)).toMatchObject({ status: "signed-out" });
    expect(credential.entries.size).toBe(0);
  } finally { await rm(dependencies.configRoot!, { recursive: true, force: true }); }
});

it("uses an environment API token before loading or refreshing a saved session", async () => {
  const request = vi.fn<typeof fetch>(async (_url, init) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer automation-token");
    return Response.json({ items: [], nextCursor: null });
  });
  const createClient = vi.fn();
  const credential = credentialFixture();
  await run(["list"], { APP_API_URL: "https://app.example", APP_API_TOKEN: "automation-token" }, request, { createClient, credentialStore: credential.store });
  expect(request).toHaveBeenCalledOnce();
  expect(createClient).not.toHaveBeenCalled();
  expect(credential.store.get).not.toHaveBeenCalled();
});

it("does not claim logout while an environment API token remains active", async () => {
  const createClient = vi.fn();
  await expect(run(["auth", "logout"], {
    APP_API_URL: "https://app.example", APP_API_TOKEN: "automation-token",
  }, fetch, { createClient })).rejects.toThrow("cannot be revoked by auth logout");
  expect(createClient).not.toHaveBeenCalled();
});

it("does not persist a failed sign-in response or expose provider diagnostics", async () => {
  const root = await mkdtemp(join(tmpdir(), "jumpstart-cli-auth-failure-"));
  const credential = credentialFixture();
  const dependencies: CliAuthDependencies = {
    configRoot: root,
    credentialStore: credential.store,
    createClient: () => ({ auth: { signInWithPassword: async () => ({ data: { session: null }, error: new Error("private-provider-detail") }) } }) as never,
    promptCredentials: async () => ({ email: "person@example.test", password: "private-password" }),
  };
  try {
    let failure: unknown;
    try { await run(["auth", "login"], config, fetch, dependencies); } catch (error) { failure = error; }
    expect(String(failure)).toContain("Supabase sign-in failed");
    expect(String(failure)).not.toContain("private-provider-detail");
    expect(credential.entries.size).toBe(0);
    expect(await readdir(root)).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("keeps credentials scoped to both origins", async () => {
  const root = await mkdtemp(join(tmpdir(), "jumpstart-cli-auth-isolation-"));
  const credential = credentialFixture();
  const dependencies: CliAuthDependencies = {
    configRoot: root, credentialStore: credential.store,
    createClient: () => ({ auth: { signInWithPassword: async () => ({
      data: { session: { access_token: "access", refresh_token: "refresh", expires_in: 3600 } }, error: null,
    }) } }) as never,
    promptCredentials: async () => ({ email: "person@example.test", password: "private-password" }),
  };
  try {
    await run(["auth", "login"], config, fetch, dependencies);
    for (const other of [{ APP_API_URL: "https://other.example" }, { SUPABASE_AUTH_URL: "https://other-auth.example" }]) {
      expect(await run(["auth", "status"], { ...config, ...other }, fetch, dependencies)).toMatchObject({ status: "signed-out" });
    }
    expect(credential.entries.size).toBe(1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("preserves an old credential until the protected copy is saved", async () => {
  const root = await mkdtemp(join(tmpdir(), "jumpstart-cli-auth-migrate-"));
  const credential = credentialFixture();
  const { directory, file } = legacyPath(root);
  const previous = JSON.stringify({
    version: 1, apiOrigin: config.APP_API_URL, authOrigin: config.SUPABASE_AUTH_URL,
    accessToken: "legacy-access", refreshToken: "legacy-refresh", expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(file, previous, { mode: 0o600 });
    const dependencies = { configRoot: root, credentialStore: credential.store };
    credential.store.set.mockRejectedValueOnce(new Error("locked"));
    await expect(run(["auth", "status"], config, fetch, dependencies)).rejects.toThrow("locked");
    expect(await readFile(file, "utf8")).toBe(previous);
    expect(await run(["auth", "status"], config, fetch, dependencies)).toMatchObject({ status: "authenticated", source: "saved-session" });
    expect([...credential.entries.values()]).toEqual([previous]);
    expect(await readdir(directory)).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("rejects a symlinked legacy credential file", async () => {
  const root = await mkdtemp(join(tmpdir(), "jumpstart-cli-auth-symlink-"));
  const credential = credentialFixture();
  const { directory, file } = legacyPath(root);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(root, "outside.json"), "{}");
  await symlink(join(root, "outside.json"), file);
  try {
    await expect(run(["auth", "status"], config, fetch, { configRoot: root, credentialStore: credential.store })).rejects.toThrow("invalid");
    expect(credential.store.set).not.toHaveBeenCalled();
    expect(await readFile(join(root, "outside.json"), "utf8")).toBe("{}");
  } finally { await rm(root, { recursive: true, force: true }); }
});
