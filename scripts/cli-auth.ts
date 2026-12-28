import { createHash } from "node:crypto";
import { lstat, unlink } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { StringDecoder } from "node:string_decoder";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { authSettings } from "../lib/auth/settings";
import { readBoundedRegularFileDetails } from "../lib/security/read-bounded-file.mjs";
import { osCredentialStore, type CliCredentialStore } from "./cli-credential-store";

const savedSession = z.object({
  version: z.literal(1),
  apiOrigin: z.string().url(),
  authOrigin: z.string().url(),
  accessToken: z.string().min(1).max(32_768),
  refreshToken: z.string().min(1).max(32_768),
  expiresAt: z.number().int().positive(),
}).strict();

type SavedSession = z.infer<typeof savedSession>;
type AuthSession = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  expires_at?: number;
};
type AuthClient = {
  auth: {
    signInWithPassword(input: { email: string; password: string }): Promise<{ data: { session: AuthSession | null }; error: unknown }>;
    refreshSession(input: { refresh_token: string }): Promise<{ data: { session: AuthSession | null }; error: unknown }>;
    setSession(input: { access_token: string; refresh_token: string }): Promise<{ data: { session: AuthSession | null }; error: unknown }>;
    signOut(input?: { scope?: "local" | "global" | "others" }): Promise<{ error: unknown }>;
  };
};

export type CliAuthDependencies = {
  createClient?: (url: string, key: string) => AuthClient;
  promptCredentials?: () => Promise<{ email: string; password: string }>;
  configRoot?: string;
  credentialStore?: CliCredentialStore;
  now?: () => number;
};

const defaultClient = (url: string, key: string): AuthClient => {
  const memory = new Map<string, string>();
  return createClient(url, key, {
    auth: {
      autoRefreshToken: false,
      detectSessionInUrl: false,
      persistSession: true,
      storage: {
        getItem: async name => memory.get(name) ?? null,
        setItem: async (name, value) => { memory.set(name, value); },
        removeItem: async name => { memory.delete(name); },
      },
    },
  }) as unknown as AuthClient;
};

function apiOriginFrom(env: Record<string, string | undefined>): string {
  let target: URL;
  try { target = new URL(env.APP_API_URL ?? "http://localhost:3000"); }
  catch { throw new Error("APP_API_URL must be an HTTP(S) origin without credentials, path, query or fragment."); }
  if (target.username || target.password || target.pathname !== "/" || target.search || target.hash || !["http:", "https:"].includes(target.protocol)) {
    throw new Error("APP_API_URL must be an HTTP(S) origin without credentials, path, query or fragment.");
  }
  if (target.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)) {
    throw new Error("Use HTTPS for remote servers.");
  }
  return target.origin;
}

function authConfiguration(env: Record<string, string | undefined>) {
  let configuration;
  try { configuration = authSettings({ ...env, AUTH_PROVIDER: "supabase" } as unknown as NodeJS.ProcessEnv); }
  catch { throw new Error("Configure SUPABASE_AUTH_URL (or SUPABASE_URL) and a public SUPABASE_PUBLISHABLE_KEY."); }
  if (!configuration) throw new Error("Configure SUPABASE_AUTH_URL (or SUPABASE_URL) and a public SUPABASE_PUBLISHABLE_KEY.");
  return configuration;
}

function sessionDirectory(env: Record<string, string | undefined>, dependencyRoot?: string): string {
  const root = dependencyRoot ?? (process.platform === "win32"
    ? env.APPDATA ?? join(homedir(), "AppData", "Roaming")
    : env.XDG_CONFIG_HOME ?? join(homedir(), ".config"));
  if (!isAbsolute(root)) throw new Error("The CLI config directory must be an absolute path.");
  return join(root, "ai-app-jumpstart", "auth");
}

function parseSession(value: string, apiOrigin: string, authOrigin: string): SavedSession {
  let decoded: unknown;
  try { decoded = JSON.parse(value); }
  catch { throw new Error("The saved CLI session is unreadable. Remove the credential store entry and sign in again."); }
  const checked = savedSession.safeParse(decoded);
  if (!checked.success || checked.data.apiOrigin !== apiOrigin || checked.data.authOrigin !== authOrigin) {
    throw new Error("The saved CLI session is invalid for this deployment. Remove the credential store entry and sign in again.");
  }
  return checked.data;
}

function invalidLegacySession(): Error {
  return new Error("The old CLI session file or its directory has an invalid path or permissions. Review it before signing in again.");
}

async function inspectLegacyFile(file: string) {
  const uid = process.getuid?.();
  const paths = [dirname(dirname(file)), dirname(file), file];
  try {
    for (const path of paths) {
      const info = await lstat(path, { bigint: true });
      if (process.platform !== "win32" && ((Number(info.mode) & 0o077) !== 0 || (uid !== undefined && info.uid !== BigInt(uid)))) {
        throw invalidLegacySession();
      }
      if (path === file) {
        if (!info.isFile() || info.size > BigInt(65_536)) throw invalidLegacySession();
        return info;
      }
      if (!info.isDirectory()) throw invalidLegacySession();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return null;
}

async function removeLegacyFile(file: string, expected: NonNullable<Awaited<ReturnType<typeof inspectLegacyFile>>>): Promise<void> {
  const actual = await inspectLegacyFile(file);
  if (!actual) return;
  if (actual.dev !== expected.dev || actual.ino !== expected.ino ||
      actual.mtimeNs !== expected.mtimeNs || actual.ctimeNs !== expected.ctimeNs || actual.size !== expected.size) {
    throw new Error("The old CLI session file changed. Close other CLI sessions and retry.");
  }
  try {
    await unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("The old CLI session file could not be removed. Check its permissions and retry.");
    }
  }
}

function sessionsFor(env: Record<string, string | undefined>, dependencies: CliAuthDependencies, apiOrigin: string, authOrigin: string) {
  const store = dependencies.credentialStore ?? osCredentialStore;
  const profile = createHash("sha256").update(`${apiOrigin}\n${authOrigin}`).digest("hex");
  const legacyFile = join(sessionDirectory(env, dependencies.configRoot), `${profile}.json`);
  const save = (value: SavedSession) => store.set(profile, JSON.stringify(value));

  return {
    async read() {
      const stored = await store.get(profile);
      if (stored !== null) return parseSession(stored, apiOrigin, authOrigin);
      const old = await inspectLegacyFile(legacyFile);
      if (!old) return null;
      const { bytes, mode } = await readBoundedRegularFileDetails(legacyFile, { maxBytes: 65_536 });
      if (process.platform !== "win32" && (mode & 0o077) !== 0) throw invalidLegacySession();
      const value = parseSession(bytes.toString("utf8"), apiOrigin, authOrigin);
      await save(value);
      await removeLegacyFile(legacyFile, old);
      return value;
    },
    save,
    async clear() {
      const old = await inspectLegacyFile(legacyFile);
      if (old) await removeLegacyFile(legacyFile, old);
      await store.remove(profile);
    },
  };
}

function sessionValue(session: AuthSession, apiOrigin: string, authOrigin: string, now: number): SavedSession {
  const expiresAt = session.expires_at ?? Math.floor(now / 1000) + session.expires_in;
  return savedSession.parse({
    version: 1, apiOrigin, authOrigin, accessToken: session.access_token,
    refreshToken: session.refresh_token, expiresAt,
  });
}

async function promptCredentials(): Promise<{ email: string; password: string }> {
  if (!process.stdin.isTTY || !process.stdout.isTTY || typeof process.stdin.setRawMode !== "function") {
    throw new Error("Supabase login requires an interactive terminal. For automation, set APP_API_TOKEN.");
  }
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  let email = "";
  try { email = await reader.question("Email: "); }
  finally { reader.close(); }

  process.stdout.write("Password: ");
  const input = process.stdin;
  input.setRawMode(true);
  input.resume();
  const decoder = new StringDecoder("utf8");
  let password = "";
  try {
    password = await new Promise<string>((resolve, reject) => {
      const onData = (chunk: Buffer) => {
        for (const character of decoder.write(chunk)) {
          if (character === "\r" || character === "\n") { cleanup(); resolve(password); return; }
          if (character === "\u0003" || character === "\u0004") { cleanup(); reject(new Error("Login cancelled.")); return; }
          if (character === "\u007f" || character === "\b") password = Array.from(password).slice(0, -1).join("");
          else if (character >= " " && character !== "\u007f") password += character;
        }
      };
      const cleanup = () => input.removeListener("data", onData);
      input.on("data", onData);
    });
  } finally {
    input.setRawMode(false);
    input.pause();
    process.stdout.write("\n");
  }
  return { email: email.trim(), password };
}

export async function runCliAuth(args: string[], env: Record<string, string | undefined> = process.env,
  dependencies: CliAuthDependencies = {}): Promise<unknown> {
  const [action, ...extra] = args;
  if (!action || action === "help") return {
    auth: "npm run app -- auth <login | status | logout> (Supabase user session in the OS credential store)",
  };
  if (extra.length || !["login", "status", "logout"].includes(action)) throw new Error("Use auth login, auth status, or auth logout.");

  const configuredToken = env.APP_API_TOKEN?.trim();
  const apiOrigin = apiOriginFrom(env);
  if (action === "status" && configuredToken) return { status: "authenticated", source: "APP_API_TOKEN", apiOrigin };
  if (action === "logout" && configuredToken) {
    throw new Error("APP_API_TOKEN is environment-provided and cannot be revoked by auth logout. Unset it to sign out of the saved Supabase session.");
  }
  const settings = authConfiguration(env);
  const sessions = sessionsFor(env, dependencies, apiOrigin, settings.url);
  const now = dependencies.now ?? Date.now;
  const makeClient = dependencies.createClient ?? defaultClient;

  if (action === "status") {
    const current = await sessions.read();
    if (!current) return { status: "signed-out", apiOrigin };
    const expired = current.expiresAt <= Math.floor(now() / 1000);
    return { status: expired ? "expired" : "authenticated", source: "saved-session", expiresAt: current.expiresAt, apiOrigin };
  }

  if (action === "login") {
    if (configuredToken) throw new Error("APP_API_TOKEN takes precedence. Unset it before creating a saved Supabase session.");
    if (await sessions.read()) throw new Error("A saved session already exists for this deployment. Run auth logout before switching accounts.");
    const input = await (dependencies.promptCredentials ?? promptCredentials)();
    const email = z.string().email().safeParse(input.email.trim());
    if (!email.success || !input.password) throw new Error("Provide a valid email and password in the interactive prompts.");
    const client = makeClient(settings.url, settings.publishableKey);
    let password = input.password;
    try {
      const { data, error } = await client.auth.signInWithPassword({ email: email.data, password });
      if (error || !data.session) throw new Error("Supabase sign-in failed. Check the account and Auth project settings.");
      const current = sessionValue(data.session, apiOrigin, settings.url, now());
      try {
        await sessions.save(current);
      } catch (storageError) {
        try { await client.auth.signOut({ scope: "local" }); }
        catch { /* Retain the actionable credential-store error. */ }
        throw storageError;
      }
      return { status: "authenticated", source: "saved-session", expiresAt: current.expiresAt, apiOrigin };
    } finally { password = ""; input.password = ""; }
  }

  const current = await sessions.read();
  if (!current) return { status: "signed-out", apiOrigin };
  const client = makeClient(settings.url, settings.publishableKey);
  let remoteRevoked = false;
  try {
    const { error: setError } = await client.auth.setSession({ access_token: current.accessToken, refresh_token: current.refreshToken });
    if (!setError) {
      const { error } = await client.auth.signOut({ scope: "local" });
      remoteRevoked = !error;
    }
  } catch { remoteRevoked = false; }
  await sessions.clear();
  return { status: "signed-out", savedSessionRemoved: true, remoteRevoked, apiOrigin };
}

export async function cliAccessToken(env: Record<string, string | undefined> = process.env,
  dependencies: CliAuthDependencies = {}): Promise<string | null> {
  const configuredToken = env.APP_API_TOKEN?.trim();
  if (configuredToken) return configuredToken;
  const apiOrigin = apiOriginFrom(env);
  let settings;
  try { settings = authConfiguration(env); }
  catch { return null; }
  const sessions = sessionsFor(env, dependencies, apiOrigin, settings.url);
  const current = await sessions.read();
  if (!current) return null;
  if (current.expiresAt > Math.floor((dependencies.now ?? Date.now)() / 1000) + 60) return current.accessToken;

  const client = (dependencies.createClient ?? defaultClient)(settings.url, settings.publishableKey);
  const { data, error } = await client.auth.refreshSession({ refresh_token: current.refreshToken });
  if (error || !data.session) throw new Error("The saved Supabase session expired or was revoked. Run npm run app -- auth login.");
  const refreshed = sessionValue(data.session, apiOrigin, settings.url, (dependencies.now ?? Date.now)());
  await sessions.save(refreshed);
  return refreshed.accessToken;
}
